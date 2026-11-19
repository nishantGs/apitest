#!/usr/bin/env bash
# Test-only TLS fixtures: a CA, a server certificate for localhost/127.0.0.1 and
# a client certificate (PEM and PFX, passphrase "test"). Never use them for anything real.
# Regenerate with: bash generate.sh   (Git Bash on Windows needs MSYS_NO_PATHCONV=1, set below)
set -euo pipefail
export MSYS_NO_PATHCONV=1
cd "$(dirname "$0")"
days=36500
openssl req -x509 -newkey rsa:2048 -nodes -keyout ca.key -out ca.pem -days $days -subj "/CN=apitest test CA" \
  -addext "basicConstraints=critical,CA:TRUE" -addext "keyUsage=critical,keyCertSign,cRLSign"
openssl req -newkey rsa:2048 -nodes -keyout server.key -out server.csr -subj "/CN=localhost"
printf 'subjectAltName=DNS:localhost,IP:127.0.0.1\nbasicConstraints=CA:FALSE\nkeyUsage=digitalSignature,keyEncipherment\nextendedKeyUsage=serverAuth\n' > server.ext
openssl x509 -req -in server.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out server.pem -days $days -extfile server.ext
openssl req -newkey rsa:2048 -nodes -keyout client.key -out client.csr -subj "/CN=apitest-client"
printf 'basicConstraints=CA:FALSE\nkeyUsage=digitalSignature\nextendedKeyUsage=clientAuth\n' > client.ext
openssl x509 -req -in client.csr -CA ca.pem -CAkey ca.key -CAcreateserial -out client.pem -days $days -extfile client.ext
openssl pkcs12 -export -out client.pfx -inkey client.key -in client.pem -passout pass:test \
  -certpbe AES-256-CBC -keypbe AES-256-CBC -macalg sha256
rm -f server.csr client.csr server.ext client.ext ca.srl
