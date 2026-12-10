# Improvements

## Detail tile keys as numbers

The backend builds a `"10/x/y"` string for every vehicle message (`tile_of` in `backend/src/live.rs`) and uses it as a map key. Number pairs would avoid that allocation.

This needs a protocol change:

- frontend sends wanted tiles as `[x, y]`
- live trips list their tiles as `[x, y]`

The gain is small (around 2k small allocations a second), so it's only worth doing alongside other protocol work.
