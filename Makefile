.PHONY: backdev frontdev dev lanproxy lan
MAKEFLAGS += -j

CERT := .cert/lan.pem
CERT_KEY := .cert/lan.key

-include walttienv
export WALTTI_ID WALTTI_SECRET

backdev:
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
