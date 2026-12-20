# Public Transit

Real-time public transit map combining static GTFS timetables, live vehicle telemetry, service alerts, and a WebTransport + WebGL2 frontend.

## Development

Enter the Nix dev shell (`nix develop`) and run:

```sh
make dev
```

Or run components individually:

- Backend: `cd backend && cargo run` (HTTP on `127.0.0.1:8000`, WebTransport on UDP `8433`)
- Frontend: `cd frontend && pnpm run dev` (Vite on `http://localhost:5173`)

### Environment Variables

Optional credentials can be placed in `.env` (gitignored) or passed via environment:

- `WALTTI_ID` / `WALTTI_SECRET` — Waltti GTFS-RT trip updates and service alerts
- `DIGITRANSIT_KEY` — Digitransit GTFS routing-data downloads (`rauma`, `varely`)
- `PORT` (default `8000`) / `WEBTRANSPORT_PORT` (default `8433`) / `FRONTEND_DIR`

## Verification

```sh
# Backend tests & clippy
cargo test --manifest-path backend/Cargo.toml
cargo clippy --manifest-path backend/Cargo.toml --all-targets

# Frontend typecheck, unit tests & production build
pnpm --dir frontend test
pnpm --dir frontend build
```

## Deployment (NixOS)

The flake exports `packages.<system>.default` and `nixosModules.default` ([module.nix](module.nix)) with strict systemd sandboxing.

## Data Sources & Credits

- **Map:** [OpenFreeMap](https://openfreemap.org/) · [© OpenMapTiles](https://openmaptiles.org/) · [© OpenStreetMap contributors](https://www.openstreetmap.org/copyright) ([ODbL](https://opendatacommons.org/licenses/odbl/))
- **Digitransit:** © [Digitransit](https://digitransit.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) — live vehicle positions and routing data. Geographic & address data based on OpenStreetMap ([ODbL](https://opendatacommons.org/licenses/odbl/)).
- **HSL:** © [HSL](https://www.hsl.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) — Helsinki region timetables, live positions (HFP), trip updates, and alerts.
- **Rail:** Source: [Fintraffic / Digitraffic](https://www.digitraffic.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) — Finnish rail timetables, live train locations, and passenger notices.
- **Waltti:** © [Waltti](https://opendata.waltti.fi/) & regional transit authorities ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) — Oulu (OSL), Jyväskylä (Linkki), Lahti (LSL), Kuopio (Vilkku), Joensuu, Lappeenranta, Hämeenlinna, Vaasa, Mikkeli, Pori, Kouvola (Koutsi), Kotka, Rovaniemi (Linkkari), Salo, and Kajaani; Tampere service alerts.
- **Föli:** © [Föli / Turku Region Public Transport](https://data.foli.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) — timetables and alerts.
- **Nysse:** © [Nysse / City of Tampere](https://www.nysse.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) — timetables and trip updates.
- **Matkahuolto:** © [Oy Matkahuolto Ab](https://www.matkahuolto.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)) — timetables for Korsisaari, Ingves & Svanbäck, and Pahkakankaan Liikenne.
- **Traficom & Rauma:** [Liikenne- ja viestintävirasto Traficom](https://www.traficom.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), VARELY) and [Rauman joukkoliikenne](https://www.rauma.fi/) ([CC BY 4.0](https://creativecommons.org/licenses/by/4.0/), Rauma) via Digitransit.
- **Härmän Liikenne:** [Härmän Liikenne Oy](https://harmanliikenne.fi/) (feed published by [Buspay Oy](https://buspay.fi/)).

Transit data from these sources is combined, processed, and adapted for live map display.
