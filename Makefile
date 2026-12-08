.PHONY: backdev frontdev dev gtfs
MAKEFLAGS += -j

GTFS := backend/gtfs/hsl.zip backend/gtfs/oulu.zip

backdev: $(GTFS)
	@cd backend && cargo run

frontdev:
	@cd frontend && pnpm run dev --port 5173 --strictPort

dev: backdev frontdev

gtfs:
	@$(MAKE) -B $(GTFS)

backend/gtfs/hsl.zip:
	@mkdir -p backend/gtfs
	curl -fsSL -o $@.tmp https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip && mv $@.tmp $@

backend/gtfs/oulu.zip:
	@mkdir -p backend/gtfs
	curl -fsSL -o $@.tmp https://tvv.fra1.digitaloceanspaces.com/229.zip && mv $@.tmp $@
