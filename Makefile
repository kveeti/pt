.PHONY: backdev frontdev frontprod dev lanproxy lan lanprod
MAKEFLAGS += -j

CERT := .cert/lan.pem
CERT_KEY := .cert/lan.key

-include .env
export WALTTI_ID WALTTI_SECRET DIGITRANSIT_KEY

backdev:
	@cd backend && cargo run

frontdev:
	@cd frontend && pnpm run dev --port 5173 --strictPort

frontprod:
	@cd frontend && pnpm run build && pnpm exec vite preview --port 5173 --strictPort

dev: backdev frontdev

lanproxy: $(CERT)
	@caddy run --adapter caddyfile --config Caddyfile

lan lanprod: export WEBTRANSPORT_PORT ?= 23433

lan: dev lanproxy

lanprod: backdev frontprod lanproxy

$(CERT):
	$(if $(LAN_IP),,$(error set LAN_IP, e.g. make lan LAN_IP=192.168.1.10))
	@mkdir -p .cert
	openssl req -x509 -newkey ec -pkeyopt ec_paramgen_curve:prime256v1 -nodes -days 365 -subj /CN=$(LAN_IP) -addext subjectAltName=IP:$(LAN_IP) -addext extendedKeyUsage=serverAuth -keyout $(CERT_KEY) -out $(CERT)
