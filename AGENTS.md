# Development Rules

## Pi upstream source

- When implementing anything that uses pi APIs, refer to the pi source at
  `../pi` (relative to this repo).

## Pi upgrades

- After updating the pi pins and shared dependency versions, run `pnpm check:pi-alignment`.
- Leave DSCode-only dependencies, such as `@napi-rs/keyring`, unchanged as part of
  a pi upgrade unless a separate dependency upgrade is requested.
