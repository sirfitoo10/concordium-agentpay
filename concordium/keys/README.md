# Account keys go here (NEVER commit the key files)

Export each testnet account's keys from the Concordium Browser Wallet and
save them in this directory, one file per role:

- `owner.keys.json`
- `agent.keys.json`
- `merchant.keys.json`
- `sponsor.keys.json`

Then point the tooling at this directory:

```bash
export CCD_KEYS_DIR="$PWD/keys"
```

Only this README is committed; `*.keys.json` is gitignored at the repo root.
Key material is loaded in-process by `accounts.ts` and never printed.
