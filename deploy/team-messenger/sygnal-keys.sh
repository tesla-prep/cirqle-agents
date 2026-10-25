#!/usr/bin/env bash
# VAPID key pair for Sygnal, the push gateway behind CIRQLE Messenger's
# notifications (Web Push). Made once per stand in <stand>/data/sygnal/ and kept:
# a new pair cuts off every browser already subscribed until it turns
# notifications on again. The private key stays in data/ (mode 600); the public
# one, base64url of the uncompressed point (the browser's applicationServerKey),
# goes to data/sygnal/vapid_public_key.txt, where element-web's cirqle/deploy.sh
# reads it into CIRQLE Messenger's config.json.
#
# Usage: deploy/team-messenger/sygnal-keys.sh prod   (configure.sh runs it too)
set -euo pipefail
cd "$(dirname "$0")/${1:?stand directory, e.g. local or prod}"

mkdir -p data/sygnal
key=data/sygnal/vapid_private_key.pem
if [ ! -f "$key" ]; then
  (umask 077 && openssl ecparam -name prime256v1 -genkey -noout | openssl pkcs8 -topk8 -nocrypt -out "$key")
fi
chmod 600 "$key"
# A P-256 public key in DER ends with the 65-byte uncompressed point.
openssl ec -in "$key" -pubout -outform DER 2>/dev/null | tail -c 65 | openssl base64 -A | tr '+/' '-_' | tr -d '=' \
  > data/sygnal/vapid_public_key.txt
echo "VAPID public key (data/sygnal/vapid_public_key.txt): $(cat data/sygnal/vapid_public_key.txt)"
