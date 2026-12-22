{ package }:
{ config, lib, ... }:

let
  cfg = config.services.publictransit;
in
{
  options.services.publictransit = {
    enable = lib.mkEnableOption "Public transit map";

    port = lib.mkOption {
      type = lib.types.port;
      default = 8000;
      description = "HTTP port on 127.0.0.1";
    };

    webtransportPort = lib.mkOption {
      type = lib.types.port;
      default = 8433;
      description = "Public UDP port for WebTransport";
    };

    environment = lib.mkOption {
      type = lib.types.attrsOf lib.types.str;
      default = { };
      description = "Extra environment variables for the service (e.g. OTEL_SERVICE_NAME, OTEL_EXPORTER_OTLP_ENDPOINT, RUST_LOG)";
    };

    environmentFile = lib.mkOption {
      type = lib.types.nullOr lib.types.str;
      default = null;
      description = "Absolute runtime path to a file with secrets and environment variables (e.g. /run/secrets/publictransit containing WALTTI_ID, WALTTI_SECRET, DIGITRANSIT_KEY, OTEL_EXPORTER_OTLP_HEADERS)";
    };
  };

  config = lib.mkIf cfg.enable {
    networking.firewall.allowedUDPPorts = [ cfg.webtransportPort ];

    users.groups.publictransit = { };
    users.users.publictransit = {
      isSystemUser = true;
      group = "publictransit";
    };

    systemd.services.publictransit = {
      description = "Public transit map";
      wantedBy = [ "multi-user.target" ];
      wants = [ "network-online.target" ];
      after = [ "network-online.target" ];
      environment = cfg.environment // {
        PORT = toString cfg.port;
        WEBTRANSPORT_PORT = toString cfg.webtransportPort;
      };

      serviceConfig = {
        ExecStart = "${package}/bin/publictransit";
        EnvironmentFile = lib.mkIf (cfg.environmentFile != null) cfg.environmentFile;
        Restart = "always";
        RestartSec = "10s";
        User = "publictransit";
        Group = "publictransit";

        StateDirectory = "publictransit";
        StateDirectoryMode = "0700";
        WorkingDirectory = "/var/lib/publictransit";

        CapabilityBoundingSet = [ "" ];
        DeviceAllow = [ "" ];
        LimitCORE = 0;
        LockPersonality = true;
        MemoryDenyWriteExecute = true;
        NoNewPrivileges = true;
        PrivateDevices = true;
        PrivateMounts = true;
        PrivateTmp = true;
        PrivateUsers = true;
        ProcSubset = "pid";
        ProtectClock = true;
        ProtectControlGroups = true;
        ProtectHome = true;
        ProtectHostname = true;
        ProtectKernelLogs = true;
        ProtectKernelModules = true;
        ProtectKernelTunables = true;
        ProtectProc = "invisible";
        ProtectSystem = "strict";
        RemoveIPC = true;
        RestrictAddressFamilies = [ "AF_INET" "AF_INET6" "AF_UNIX" ];
        RestrictNamespaces = true;
        RestrictRealtime = true;
        RestrictSUIDSGID = true;
        SystemCallArchitectures = "native";
        SystemCallFilter = [ "@system-service" "~@privileged" "~@resources" ];
        UMask = "0077";
      };
    };
  };
}
