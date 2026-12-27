#!/usr/bin/env bash
# =================================================================
# Builds JEE Archive's Azure side (GO_LIVE.md S2.6 / 2.7). Run on the Mac,
# after `az login` (Azure for Students):
#
#   bash deploy/azure/provision.sh           show the plan, ask, then create
#   bash deploy/azure/provision.sh --check   list what exists, change nothing
#   bash deploy/azure/provision.sh --plan    show the plan only
#
# Creates only what is listed below, all in resource group `jeearchive`:
#   - network `jeearchive-net` 10.20.0.0/16: subnet `vm` (firewall: in 22,
#     80, 443 only) and subnet `db` (handed to Azure MySQL, no internet);
#   - fixed public IPv4 `jeearchive-ip`;
#   - VM `jeearchive-vm` (Standard_B2als_v2: 2 vCPU, 4 GB; Ubuntu 24.04;
#     32 GB Standard SSD; user `deploy`, SSH key only);
#   - Azure Database for MySQL `jeearchive-db` (8.4, Burstable B1ms, 32 GB,
#     7-day backups, private access only) + its private DNS zone;
#   - MySQL settings (utf8mb4_unicode_ci, slow query log, TLS required, UTC)
#     and the empty database `jeearchive`.
# Nothing else: no auto-shutdown, no Azure Backup, no extra disks.
#
# Secrets come from ~/jeearchive-move/azure.env (chmod 600), never from this
# file, and are never printed:
#   MYSQL_ADMIN_USER=...       MySQL admin login (not "admin"/"root")
#   MYSQL_ADMIN_PASSWORD=...   upper + lower case letters and digits, 24+ chars
# Safe to run again: each step skips what already exists.
# =================================================================
set -euo pipefail
export PYTHONWARNINGS=ignore # az's Python prints harmless syntax warnings

LOCATION=indiasouthcentral # the student offer allows no other Indian region
RG=jeearchive
VNET=jeearchive-net
VNET_CIDR=10.20.0.0/16
SUBNET_VM=vm
SUBNET_VM_CIDR=10.20.1.0/24
SUBNET_DB=db
SUBNET_DB_CIDR=10.20.2.0/24
NSG=jeearchive-vm-nsg
IP=jeearchive-ip
VM=jeearchive-vm
VM_SIZE=Standard_B2als_v2
VM_IMAGE=Ubuntu2404
VM_USER=deploy
DB=jeearchive-db
DB_SKU=Standard_B1ms
DB_TIER=Burstable
DB_VERSION=8.4
DB_STORAGE_GB=32
DB_NAME=jeearchive
DNS_ZONE=jeearchive-db.private.mysql.database.azure.com
SSH_PUB="$HOME/.ssh/jeearchive_vps.pub"
SECRETS="$HOME/jeearchive-move/azure.env"
TAGS=(app=jeearchive)

MODE=${1:-create}
case "$MODE" in create | --check | --plan) ;; *) echo "Use: provision.sh [--check|--plan]"; exit 1 ;; esac

say() { printf '\n== %s\n' "$*"; }
exists() { "$@" >/dev/null 2>&1; }

# --- Preflight: right account, key and secrets present --------------------
sub_name=$(az account show --query name -o tsv 2>/dev/null) || { echo "Not signed in: run az login"; exit 1; }
[ "$sub_name" = "Azure for Students" ] || { echo "Current subscription is \"$sub_name\", expected \"Azure for Students\". Stopping."; exit 1; }
SUB_ID=$(az account show --query id -o tsv)

if [ "$MODE" = --check ]; then
  say "Resources in $RG ($sub_name)"
  az resource list -g "$RG" --query "[].{name:name, type:type, location:location}" -o table 2>/dev/null || echo "(group $RG doesn't exist)"
  if exists az mysql flexible-server show -g "$RG" -n "$DB"; then
    say "MySQL $DB"
    az mysql flexible-server show -g "$RG" -n "$DB" --query "{state:state, version:version, sku:sku.name, storageGB:storage.storageSizeGb, backupDays:backup.backupRetentionDays, publicAccess:network.publicNetworkAccess, fqdn:fullyQualifiedDomainName}" -o table
  fi
  if exists az vm show -g "$RG" -n "$VM"; then
    say "VM $VM"
    az vm show -d -g "$RG" -n "$VM" --query "{power:powerState, size:hardwareProfile.vmSize, publicIp:publicIps, privateIp:privateIps}" -o table
  fi
  exit 0
fi

[ -f "$SSH_PUB" ] || { echo "Missing $SSH_PUB (GO_LIVE 2.5)"; exit 1; }
[ -f "$SECRETS" ] || { echo "Missing $SECRETS (GO_LIVE 2.7)"; exit 1; }
[ "$(stat -f %Lp "$SECRETS" 2>/dev/null || stat -c %a "$SECRETS")" = 600 ] || { echo "$SECRETS must be chmod 600"; exit 1; }
# shellcheck disable=SC1090
set -a; . "$SECRETS"; set +a
: "${MYSQL_ADMIN_USER:?missing in azure.env}" "${MYSQL_ADMIN_PASSWORD:?missing in azure.env}"
case "$MYSQL_ADMIN_USER" in admin | root | administrator | azure_superuser | azure_pg_admin | guest | public) echo "MYSQL_ADMIN_USER can't be $MYSQL_ADMIN_USER"; exit 1 ;; esac
pw_ok() { [ ${#1} -ge 16 ] && [[ $1 =~ [A-Z] ]] && [[ $1 =~ [a-z] ]] && [[ $1 =~ [0-9] ]]; }
pw_ok "$MYSQL_ADMIN_PASSWORD" || { echo "MYSQL_ADMIN_PASSWORD needs 16+ chars with upper, lower and digits (Azure's rule)"; exit 1; }

cat <<PLAN

Plan (subscription "$sub_name", region $LOCATION, group $RG):
  network   $VNET $VNET_CIDR: $SUBNET_VM $SUBNET_VM_CIDR (+ firewall $NSG: in 22, 80, 443),
            $SUBNET_DB $SUBNET_DB_CIDR (delegated to Azure MySQL)
  IP        $IP (Standard, static IPv4)
  VM        $VM: $VM_SIZE, $VM_IMAGE, 32 GB StandardSSD_LRS, user $VM_USER, key $(ssh-keygen -lf "$SSH_PUB" | awk '{print $2}')
  MySQL     $DB: $DB_VERSION, $DB_TIER $DB_SKU, ${DB_STORAGE_GB} GB (no auto-grow), backups 7 days,
            no geo-backup, no HA, private access only, DNS zone $DNS_ZONE
  database  $DB_NAME (utf8mb4 / utf8mb4_unicode_ci)
  Estimated cost: VM ~\$31 + disk \$2.64 + IP \$3.65 + DNS \$0.50 per month; MySQL \$0 (free offer).
PLAN
[ "$MODE" = --plan ] && exit 0

printf '\nType "create" to build this: '
read -r answer
[ "$answer" = create ] || { echo "Nothing created."; exit 1; }

# Secrets go to az through files (az reads "@file"), never on a command line.
TMP=$(mktemp -d); chmod 700 "$TMP"; trap 'rm -rf "$TMP"' EXIT
printf '%s' "$MYSQL_ADMIN_PASSWORD" > "$TMP/admin-pw"

say "Resource providers (free, one-time)"
for p in Microsoft.Network Microsoft.Compute Microsoft.DBforMySQL; do
  state=$(az provider show -n "$p" --query registrationState -o tsv 2>/dev/null || echo NotRegistered)
  if [ "$state" != Registered ]; then echo "registering $p"; az provider register -n "$p" --wait; else echo "$p: registered"; fi
done

say "Resource group $RG"
exists az group show -n "$RG" || az group create -n "$RG" -l "$LOCATION" --tags "${TAGS[@]}" -o none
echo ok

say "Firewall $NSG"
if ! exists az network nsg show -g "$RG" -n "$NSG"; then
  az network nsg create -g "$RG" -n "$NSG" -l "$LOCATION" --tags "${TAGS[@]}" -o none
fi
rule() { # name priority protocol port
  exists az network nsg rule show -g "$RG" --nsg-name "$NSG" -n "$1" ||
    az network nsg rule create -g "$RG" --nsg-name "$NSG" -n "$1" --priority "$2" --direction Inbound \
      --access Allow --protocol "$3" --source-address-prefixes Internet --source-port-ranges '*' \
      --destination-address-prefixes '*' --destination-port-ranges "$4" -o none
}
rule allow-ssh 100 Tcp 22
rule allow-http 110 Tcp 80
rule allow-https 120 Tcp 443
rule allow-http3 130 Udp 443
echo "in: 22, 80, 443 (everything else stays closed by Azure's default deny)"

say "Network $VNET"
if ! exists az network vnet show -g "$RG" -n "$VNET"; then
  az network vnet create -g "$RG" -n "$VNET" -l "$LOCATION" --address-prefixes "$VNET_CIDR" \
    --subnet-name "$SUBNET_VM" --subnet-prefixes "$SUBNET_VM_CIDR" --network-security-group "$NSG" \
    --tags "${TAGS[@]}" -o none
fi
if ! exists az network vnet subnet show -g "$RG" --vnet-name "$VNET" -n "$SUBNET_DB"; then
  az network vnet subnet create -g "$RG" --vnet-name "$VNET" -n "$SUBNET_DB" \
    --address-prefixes "$SUBNET_DB_CIDR" --delegations Microsoft.DBforMySQL/flexibleServers -o none
fi
DB_SUBNET_ID=$(az network vnet subnet show -g "$RG" --vnet-name "$VNET" -n "$SUBNET_DB" --query id -o tsv)
echo ok

say "Public IP $IP"
exists az network public-ip show -g "$RG" -n "$IP" ||
  az network public-ip create -g "$RG" -n "$IP" -l "$LOCATION" --sku Standard --allocation-method Static \
    --version IPv4 --tags "${TAGS[@]}" -o none
echo "$(az network public-ip show -g "$RG" -n "$IP" --query ipAddress -o tsv)"

say "Private DNS zone for MySQL"
exists az network private-dns zone show -g "$RG" -n "$DNS_ZONE" ||
  az network private-dns zone create -g "$RG" -n "$DNS_ZONE" --tags "${TAGS[@]}" -o none
exists az network private-dns link vnet show -g "$RG" -z "$DNS_ZONE" -n "$VNET-link" ||
  az network private-dns link vnet create -g "$RG" -z "$DNS_ZONE" -n "$VNET-link" -v "$VNET" -e false -o none
DNS_ZONE_ID=$(az network private-dns zone show -g "$RG" -n "$DNS_ZONE" --query id -o tsv)
echo ok

say "VM $VM"
if ! exists az vm show -g "$RG" -n "$VM"; then
  az vm create -g "$RG" -n "$VM" -l "$LOCATION" --image "$VM_IMAGE" --size "$VM_SIZE" \
    --admin-username "$VM_USER" --authentication-type ssh --ssh-key-values "@$SSH_PUB" \
    --vnet-name "$VNET" --subnet "$SUBNET_VM" --nsg "" --public-ip-address "$IP" \
    --os-disk-name "$VM-os" --os-disk-size-gb 32 --storage-sku StandardSSD_LRS \
    --nic-delete-option Delete --os-disk-delete-option Delete \
    --tags "${TAGS[@]}" -o none
  # Managed boot diagnostics: needed for the serial console (the way in if SSH ever breaks).
  az vm boot-diagnostics enable -g "$RG" -n "$VM" -o none
fi
az vm show -d -g "$RG" -n "$VM" --query "{power:powerState, size:hardwareProfile.vmSize, publicIp:publicIps}" -o table

say "MySQL $DB (takes 5-10 minutes)"
if ! exists az mysql flexible-server show -g "$RG" -n "$DB"; then
  az mysql flexible-server create -g "$RG" -n "$DB" -l "$LOCATION" \
    --admin-user "$MYSQL_ADMIN_USER" --admin-password "@$TMP/admin-pw" \
    --tier "$DB_TIER" --sku-name "$DB_SKU" --version "$DB_VERSION" \
    --storage-size "$DB_STORAGE_GB" --storage-auto-grow Disabled --auto-scale-iops Disabled \
    --backup-retention 7 --geo-redundant-backup Disabled --high-availability Disabled \
    --subnet "$DB_SUBNET_ID" --private-dns-zone "$DNS_ZONE_ID" \
    --tags "${TAGS[@]}" --yes -o none
fi

say "MySQL settings"
param() {
  local now
  now=$(az mysql flexible-server parameter show -g "$RG" -s "$DB" -n "$1" --query value -o tsv)
  if [ "$now" = "$2" ]; then echo "$1 = $2"; else
    az mysql flexible-server parameter set -g "$RG" -s "$DB" -n "$1" -v "$2" -o none; echo "$1: $now -> $2"
  fi
}
param character_set_server utf8mb4
param collation_server utf8mb4_unicode_ci
param slow_query_log ON
param long_query_time 1
param require_secure_transport ON
param time_zone +00:00
echo "lower_case_table_names = $(az mysql flexible-server parameter show -g "$RG" -s "$DB" -n lower_case_table_names --query value -o tsv) (S0.3 was tested with 1)"

say "Database $DB_NAME"
exists az mysql flexible-server db show -g "$RG" -s "$DB" -d "$DB_NAME" ||
  az mysql flexible-server db create -g "$RG" -s "$DB" -d "$DB_NAME" --charset utf8mb4 --collation utf8mb4_unicode_ci -o none
echo ok

say "Done"
az mysql flexible-server show -g "$RG" -n "$DB" --query "{state:state, version:version, sku:sku.name, publicAccess:network.publicNetworkAccess, fqdn:fullyQualifiedDomainName}" -o table
echo
echo "VM public IP: $(az network public-ip show -g "$RG" -n "$IP" --query ipAddress -o tsv)"
echo "Next: ssh -i ~/.ssh/jeearchive_vps $VM_USER@<that IP>, then GO_LIVE 2.8."
