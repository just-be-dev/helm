# The Mac installer

Rune's `scripts/mac-app` (commit `e95581f`, MIT, unchanged), copied here so that installing the app needs neither Cargo
nor a Rune checkout. It stages the new bundle beside `~/Applications/<name>.app`, waits while the running app is busy
(`~/Library/Caches/mac-app/busy/<pid>`), quits it, swaps the bundles in one step and opens the new one. When that one
doesn't report ready within 15 s (`RUNE_READY_DIR`) it puts the old bundle back and opens it.

`scripts/app-install.sh` runs it; `scripts/blood-install.sh` and `mise run app:install-rust` say with what.
