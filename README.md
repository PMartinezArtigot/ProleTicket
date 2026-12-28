# ProleTicket

ProleTicket is a research prototype for selling, reselling and checking venue tickets using the Blockchain as a fundamental tool for validation of information. Organizers can list events and their tickets on Ethereum, and venue staff can verify that the person presenting a ticket controls the wallet that holds it.

The project implements the same ticket lifecycle with **ERC-721** and **ERC-1155**. Each ERC-1155 ticket ID has a single unit, so a specific seat or admission right can be checked and redeemed individually.

> [!IMPORTANT]
> This is a master's thesis prototype for local Hardhat and Arbitrum Sepolia. Checkout simulates a card payment. Use fictitious card details, dedicated test wallets and test ETH only. The project has not been audited for production use.

## How a ticket works

| Stage | What the user does | What the system checks |
| --- | --- | --- |
| Publish | An organizer defines an event, ticket categories and sale conditions. | The organizer has the required role on the selected deployment. |
| Buy | A customer signs in with Ethereum and completes a simulated checkout. | The API records authorization. An issuance worker mints the ticket and verifies the transaction receipt. |
| Resell | The holder signs a listing or cancellation. A second customer can buy a listed ticket. | The marketplace checks ownership, the resale window and the price ceiling. Settlement transfers the ticket to the new holder. |
| Enter | Venue staff display a challenge. The holder scans it, signs a short-lived pass and shows the response QR code. | An authorized scanner submits the signed credential. The contract checks the holder, event, scanner, deadline and unused challenge before recording entry. |
| Redeem a benefit | An admitted holder presents a pass for an included VIP benefit. | Each benefit can be consumed once, separately from entry. |

The ticket price and service fees are simulated off-chain. Relayers use test ETH for issuance and resale transactions. Venue staff use their own test wallet to submit redemptions. Optional assistance requests stay in PostgreSQL and are associated with the current holder.

The [marketplace](packages/contracts/contracts/ResaleMarketplace.sol) enforces the resale rules on transfers through ProleTicket. They cannot prevent a private side payment or the sharing of a wallet. A signature proves control of a wallet. Establishing the holder’s civil identity would require a separate check.

## Repository

| Path | Responsibility |
| --- | --- |
| [apps/web](apps/web) | React, TypeScript and Vite application. Uses wagmi and viem for wallet interaction, plus camera-based QR scanning. |
| [apps/api](apps/api) | Express API, Sign-In with Ethereum (SIWE), sessions, role checks, mock checkout and background workers. |
| [packages/contracts](packages/contracts) | Solidity contracts, Hardhat configuration, deployment scripts and tests. |
| [database/migrations](database/migrations) | PostgreSQL schemas for users, orders, ownership, transaction attempts and gate activity. |
| [scripts](scripts) | Local health checks and the HTTPS gateway for mobile admission. |

## Development profiles

| Profile | Chain ID | Web application | API | PostgreSQL database |
| --- | ---: | --- | --- | --- |
| Local Hardhat | 31337 | <http://localhost:5173> | `127.0.0.1:3001` | `proleticket` |
| Arbitrum Sepolia | 421614 | <http://localhost:5174> | `127.0.0.1:3002` | `proleticket_arbitrum_sepolia` |

The web build, API, database, contracts and wallet must agree on the network. The Sepolia profile uses the public Arbitrum RPC by default and runs independently of the local Hardhat node.

## Install and test

Use Bash on Linux or WSL, Git, Node.js as pinned in [.nvmrc](.nvmrc), npm, PostgreSQL and a browser with MetaMask. The mobile gateway tests also use OpenSSL. Run commands from the repository root unless a block changes directory.

```bash
git clone https://github.com/PMartinezArtigot/ProleTicket.git
cd ProleTicket
# If using nvm
nvm install
nvm use

npm ci
npm ci --prefix apps/api
npm ci --prefix apps/web
npm ci --prefix packages/contracts
```

These checks exercise the network profiles, admission and resale policies, frontend and mobile gateway without sending testnet transactions.

```bash
(cd apps/api && node --import tsx --test tests/networkProfiles.test.ts \
  tests/admissionCredentials.test.ts tests/admissionRedemption.test.ts \
  tests/resaleIntentTiming.test.ts tests/resaleListingWork.test.ts tests/workerPacing.test.ts)
(cd apps/web && TSX_TSCONFIG_PATH=tsconfig.app.json node --import tsx --test tests/*.test.ts)
node --test scripts/mobileAdmissionGateway*.test.mjs
npm run build:arbitrum-sepolia --prefix apps/web
```

Run the Solidity test suite separately with `(cd packages/contracts && npx hardhat test)`. Hardhat may need to download the compiler on first use.

## First-time setup

Skip this section when restarting a configured deployment. An operational installation requires a database, contract artifacts, deployment manifests and matching role assignments. Private deployment files are excluded from Git.

<details>
<summary><strong>1. Create a database and configure the API</strong></summary>

Start PostgreSQL. Create a login named `proleticket_app` if needed and make it the owner of the empty database for your chosen profile. For example, on Ubuntu with a local PostgreSQL administrator, the following commands initialize the Sepolia database.

```bash
sudo -u postgres createuser --pwprompt proleticket_app
sudo -u postgres createdb --owner=proleticket_app proleticket_arbitrum_sepolia
cp -n apps/api/.env.arbitrum-sepolia.example apps/api/.env.arbitrum-sepolia
chmod 600 apps/api/.env.arbitrum-sepolia
```

For Hardhat, use the database name `proleticket` and copy [apps/api/.env.example](apps/api/.env.example) to `apps/api/.env`. Set `ADMISSION_DEPLOYMENT_ENABLED=true` for local controller deployment. Set the database password in the chosen private file. Keep PostgreSQL on `127.0.0.1:5432`.

Apply the migrations in order **once, to an empty database**. Change `db` for Hardhat. Migration 025 sets the Sepolia network marker before any users or events are created.

```bash
(
  set -e
  db=proleticket_arbitrum_sepolia
  for migration in database/migrations/*.sql
  do
    psql -X -v ON_ERROR_STOP=1 -h 127.0.0.1 -U proleticket_app -d "$db" -f "$migration"
  done
)
```

In the [Sepolia environment template](apps/api/.env.arbitrum-sepolia.example), fill in the four distinct public addresses for the administrator, minter, resale relayer and settlement worker. Keep the bootstrap organizer separate. Use the matching private keys only in the processes that sign transactions. Keep `MOCK_PAYMENTS_ONLY=true` and `PT_TESTNET_BROADCAST=NO` for the API.

</details>

<details>
<summary><strong>2. Deploy contracts for one network</strong></summary>

**Arbitrum Sepolia.** Export `PT_DEPLOY_ADMIN_ADDRESS`, `PT_DEPLOY_ORGANIZER_ADDRESS` and a positive `PT_DEPLOY_BUDGET_ETH` in the deployment shell. Build the isolated artifacts and review the read-only preflight.

```bash
cd packages/contracts
npx hardhat --config hardhat.arbitrum.config.ts build --build-profile arbitrumSepolia
PT_DEPLOY_ACTION=preflight npx hardhat --config hardhat.arbitrum.config.ts \
  --network arbitrumSepolia run --no-compile scripts/deployArbitrumSepolia.ts
```

Preflight sends no transactions. For a new deployment, review the [deployment script](packages/contracts/scripts/deployArbitrumSepolia.ts), fund the dedicated administrator with test ETH and supply `ARBITRUM_SEPOLIA_DEPLOYER_KEY` privately. Run the same command with `PT_DEPLOY_ACTION=deploy` and `PT_TESTNET_DEPLOY=YES`. Back up the journal and manifests under `deployments/arbitrum-sepolia/` privately. If interrupted, inspect the pending transaction before using the script's resume mode.

**Local Hardhat.** Start `(cd packages/contracts && npx hardhat node)` in a separate terminal. Keep it running. The resale and admission scripts check the ticket registry, so synchronize the event managers and ticket contracts first. Run this block from the repository root in a fresh shell with the local API environment.

```bash
(
  set -e
  cd packages/contracts
  for script in deployEventManager deployEventManagerV2 deployTicketPasses
  do
    npx hardhat run "scripts/$script.ts" --network localhost
  done
  (cd ../../apps/api && npm run deployments:sync && npm run ticket-deployments:sync)
  npx hardhat run scripts/deployResaleMarketplaces.ts --network localhost
  npx hardhat run scripts/deployAdmissionControllers.ts --network localhost
)
```

A fresh in-memory node loses previous chain state. Keep its deployment registry and test database consistent with the running chain.

</details>

<details>
<summary><strong>3. Register the contracts and initialize roles</strong></summary>

From the repository root, select the API environment. For local Hardhat, replace `.env.arbitrum-sepolia` with `.env` and skip the first two npm commands if you already synchronized the managers and tickets. Stop if a registry check fails.

```bash
cd apps/api
export DOTENV_CONFIG_PATH="$PWD/.env.arbitrum-sepolia"
npm run deployments:sync &&
npm run ticket-deployments:sync &&
npm run resale-deployments:sync &&
npm run admission-deployments:sync
```

On an **empty Sepolia user database**, run `PT_TESTNET_BOOTSTRAP=YES npm run testnet:bootstrap` once before the first sign-in. This creates the administrator and organizer from the verified deployment. Use the administration interface for subsequent role changes.

Review the required permissions before running `primary-issuance:grant`, `resale-deployments:grant` and `admission-deployments:grant` with npm. They require the appropriate signing keys and enabled services. A Sepolia grant explicitly opts in to a transaction, for example `PT_TESTNET_BROADCAST=YES npm run primary-issuance:grant`. Verify the resulting permissions in the same API shell.

```bash
npm run ticket-deployments:check &&
npm run resale-deployments:check &&
npm run admission-deployments:check
```

</details>

## Start a configured deployment

Start PostgreSQL and use a separate terminal for each service. Choose one profile per session.

| Service | Arbitrum Sepolia | Local Hardhat |
| --- | --- | --- |
| Chain | Public RPC | `cd packages/contracts && npx hardhat node` |
| API | `cd apps/api && DOTENV_CONFIG_PATH=.env.arbitrum-sepolia PT_TESTNET_BROADCAST=NO npm run dev` | `cd apps/api && PT_NETWORK=local DOTENV_CONFIG_PATH=.env npm run dev` |
| Web | `cd apps/web && npm run dev:arbitrum-sepolia` | `cd apps/web && npm run dev` |

For Sepolia, check both endpoints and open [the workspace](http://localhost:5174/workspace). For Hardhat, use API port 3001 and web port 5173.

```bash
curl -fsS http://127.0.0.1:3002/api/health
curl -fsS http://127.0.0.1:3002/api/blockchain/versioned/health
```

The first response should report a connected database and the expected chain ID. The second should report `READY`.

### Background workers

Each worker runs separately from the API. In each worker terminal, enter `apps/api` and select the profile with `export DOTENV_CONFIG_PATH="$PWD/.env.arbitrum-sepolia"`. Supply the corresponding signer and enable only the services you need. The following commands authorize **testnet transactions**. For a local run, use `.env` and omit the broadcast flag. The local worker keys must match the development accounts in [network.ts](apps/api/src/blockchain/network.ts).

| Command | When to run it |
| --- | --- |
| `PT_TESTNET_BROADCAST=YES npm run role-sync:versioned` | An organizer role has changed. |
| `PT_TESTNET_BROADCAST=YES npm run primary-issuance:once` | A mock payment has been authorized and a ticket awaits issuance. Use `primary-issuance` for continuous processing. |
| `PT_TESTNET_BROADCAST=YES npm run resale-listing-relayer` | A holder signs a listing or a cancellation. |
| `PT_TESTNET_BROADCAST=YES npm run resale-settlement-relayer` | A second customer has completed resale checkout. |

If the public RPC rate-limits requests, stop idle workers and let active workers back off. Check any pending transaction by its hash before retrying.

## Mobile admission demo

Use two phones on the same trusted Wi-Fi network. Assign the scanner wallet the `VENUE_STAFF` role and have the organizer authorize it for the event. Fund that wallet with test ETH. The second wallet must hold an issued ticket for the event.

1. Choose a reachable private IPv4 address and port for the gateway. Use a TLS certificate that covers that address and is trusted by both phones.
2. Set the API's `APP_ORIGIN` to the exact HTTPS origin, including the port, and restart the API. If using WSL, allow access to the gateway port from your private network only.
3. Build and launch the gateway from the repository root. Replace the sample IP and certificate paths with your own.

```bash
npm run build:arbitrum-sepolia --prefix apps/web
export MOBILE_NETWORK=arbitrum-sepolia
export MOBILE_DIST=apps/web/dist-arbitrum-sepolia
export MOBILE_BIND=192.168.1.20
export MOBILE_ORIGIN=https://192.168.1.20:8443
export MOBILE_TLS_CERT="$HOME/.certs/proleticket.crt"
export MOBILE_TLS_KEY="$HOME/.certs/proleticket.key"
node scripts/mobileAdmissionGateway.mjs
```

Open the HTTPS origin in the MetaMask browser on each phone. Sign in with the two different wallets and grant camera access. The scanner displays a challenge, the holder signs the response, and the scanner reads it and submits redemption. The [admission contract](packages/contracts/contracts/AdmissionController.sol) limits a credential to 120 seconds. The event window may shorten that time. **Wait for confirmed entry before admitting the holder.** If the pass expires, request a new challenge. A second entry with the same ticket should be rejected.

Restore the desktop `APP_ORIGIN` before returning to localhost. Keep PostgreSQL, the API, private keys and the Hardhat RPC off the public network.

## Academic context

Developed by **Pau Martínez Artigot** for the Master's Degree in Cybersecurity and Privacy, Blockchain Systems, at the Universitat Oberta de Catalunya (UOC).
