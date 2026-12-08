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
  };

  config = lib.mkIf cfg.enable {
    networking.firewall.allowedUDPPorts = [ 4433 ];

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
      environment.PORT = toString cfg.port;

      serviceConfig = {
        ExecStart = "${package}/bin/publictransit";
        Restart = "always";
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
