#!/bin/sh
# Makes a test authority and good and bad certificates of it.   certs.sh DIR
set -eu
mkdir -p "$1"; cd "$1"
openssl=${OPENSSL:-openssl}
new() { $openssl genpkey -algorithm EC -pkeyopt ec_paramgen_curve:P-256 -out "$1.key" 2>/dev/null; }
# sign NAME ISSUER DAYS SUBJECT EXTENSIONS
sign() {
  new "$1"
  printf '%s\n' "$5" > "$1.ext"
  $openssl req -new -key "$1.key" -subj "/CN=$4" -out "$1.csr"
  if [ "$2" = "$1" ]; then $openssl x509 -req -in "$1.csr" -signkey "$1.key" -days "$3" -extfile "$1.ext" -out "$1.crt" 2>/dev/null
  else $openssl x509 -req -in "$1.csr" -CA "$2.crt" -CAkey "$2.key" -CAcreateserial -days "$3" -extfile "$1.ext" -out "$1.crt" 2>/dev/null; fi
}
ca='basicConstraints=critical,CA:TRUE
keyUsage=critical,keyCertSign,cRLSign
subjectKeyIdentifier=hash'
leaf() { printf 'basicConstraints=critical,CA:FALSE\nkeyUsage=critical,digitalSignature\nextendedKeyUsage=serverAuth\nsubjectAltName=%s' "$1"; }
sign root root 3650 'Trial Root' "$ca"
sign other other 3650 'Trial Stranger' "$ca"
sign middle root 1000 'Trial Intermediate' "$ca"
# More than 14 days, so nobody can take it for a pinned one.
sign good middle 90 localhost "$(leaf DNS:localhost,DNS:peer.example,IP:127.0.0.1)"
sign renewed middle 90 localhost "$(leaf DNS:localhost,DNS:peer.example,IP:127.0.0.1)"
sign wrongname middle 90 other.example "$(leaf DNS:other.example)"
sign unknown other 90 localhost "$(leaf DNS:localhost,DNS:peer.example,IP:127.0.0.1)"
sign self self 90 localhost "$(leaf DNS:localhost,DNS:peer.example,IP:127.0.0.1)"
new expired
printf '%s\n' "$(leaf DNS:localhost,DNS:peer.example,IP:127.0.0.1)" > expired.ext
$openssl req -new -key expired.key -subj /CN=localhost -out expired.csr
mkdir -p db; : > db/index.txt; echo 01 > db/serial
printf '[ca]\ndefault_ca=d\n[d]\ndatabase=db/index.txt\nserial=db/serial\nnew_certs_dir=db\ndefault_md=sha256\npolicy=p\n[p]\ncommonName=supplied\n' > ca.cnf
$openssl ca -batch -config ca.cnf -cert middle.crt -keyfile middle.key -in expired.csr -extfile expired.ext \
  -startdate 20250101000000Z -enddate 20250301000000Z -notext -out expired.crt 2>/dev/null
for one in good renewed wrongname expired; do cat "$one.crt" middle.crt > "$one.pem"; done
cp unknown.crt unknown.pem; cp self.crt self.pem
cp good.crt nochain.pem; cp good.key nochain.key
