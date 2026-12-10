.PHONY: backdev frontdev dev lanproxy lan gtfs
MAKEFLAGS += -j

GTFS := backend/gtfs/hsl.zip backend/gtfs/oulu.zip
CERT := .cert/lan.pem
CERT_KEY := .cert/lan.key

backdev: $(GTFS)
	@cd backend && cargo run

frontdev:
	@cd frontend && pnpm run dev --port 5173 --strictPort

dev: backdev frontdev

lanproxy: $(CERT)
	@caddy run --adapter caddyfile --config Caddyfile

lan: dev lanproxy

$(CERT):
	$(if $(LAN_IP),,$(error set LAN_IP, e.g. make lan LAN_IP=192.168.1.10))
	@mkdir -p .cert
	openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 -subj /CN=$(LAN_IP) -addext subjectAltName=IP:$(LAN_IP) -addext extendedKeyUsage=serverAuth -keyout $(CERT_KEY) -out $(CERT)

gtfs:
	@$(MAKE) -B $(GTFS)

backend/gtfs/hsl.zip:
	@mkdir -p backend/gtfs
	curl -fsSL -o $@.tmp https://infopalvelut.storage.hsldev.com/gtfs/hsl.zip && mv $@.tmp $@

backend/gtfs/oulu.zip:
	@mkdir -p backend/gtfs
	curl -fsSL -o $@.tmp https://tvv.fra1.digitaloceanspaces.com/229.zip && mv $@.tmp $@
