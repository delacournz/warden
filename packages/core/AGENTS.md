# @delacour/warden-core

Lease registry, allocation, device providers, build cache. No CLI code.

- Goldens (`warden-golden-*`, `InventoryDevice.golden`) are clone sources only: never allocate, adopt, gc or pool-count them. Bump `GOLDEN_RECIPE` when the build steps change.
- Never shut down or erase a device warden did not create or lease.
