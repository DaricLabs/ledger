#!/bin/sh
# Makes a private certificate authority and the two certificates of the mutual
# TLS link between the anchor worker and the anchor signer.
# For development and tests only.
set -eu

out=${1:?usage: dev-certs.sh <output-directory>}
mkdir -p "$out"
cd "$out"
umask 077

ec_key() {
  openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1"
}

cat > ca.cnf <<'CNF'
[req]
prompt = no
distinguished_name = dn
x509_extensions = ext
[dn]
CN = daric-anchoring-dev-ca
[ext]
basicConstraints = critical, CA:TRUE, pathlen:0
keyUsage = critical, keyCertSign, cRLSign
subjectKeyIdentifier = hash
CNF
ec_key ca.key
openssl req -x509 -new -key ca.key -sha256 -days 365 -config ca.cnf -out ca.crt
rm ca.cnf

# leaf <name> <extendedKeyUsage> <subjectAltName>
leaf() {
  ec_key "$1.key"
  openssl req -new -key "$1.key" -subj "/CN=$1" -out "$1.csr"
  cat > "$1.ext" <<CNF
basicConstraints = critical, CA:FALSE
keyUsage = critical, digitalSignature
extendedKeyUsage = $2
subjectAltName = $3
CNF
  openssl x509 -req -in "$1.csr" -CA ca.crt -CAkey ca.key -CAcreateserial \
    -sha256 -days 365 -extfile "$1.ext" -out "$1.crt"
  rm "$1.csr" "$1.ext"
}

leaf anchor-signer serverAuth 'DNS:anchor-signer, DNS:localhost, IP:127.0.0.1'
leaf anchor-worker clientAuth 'DNS:anchor-worker'

# Certificates are public; only the keys stay readable by their owner alone.
chmod 644 ./*.crt
