// Prints, for each curve that go-libp2p reads, a private key message, its public key message, its peer ID, and a signature over
// "hello", from fixed scalars. The vectors in pkg/peer/ecdsa_tests.blood come from here. With three arguments it reads a public key
// message, a message and a signature, all in hex, and says whether go-libp2p accepts them.
package main

import (
	"crypto/ecdsa"
	"crypto/elliptic"
	"crypto/sha512"
	"encoding/hex"
	"fmt"
	"math/big"
	"os"

	"github.com/libp2p/go-libp2p/core/crypto"
	"github.com/libp2p/go-libp2p/core/peer"
)

func must[T any](v T, err error) T {
	if err != nil {
		fmt.Println("refused:", err)
		os.Exit(1)
	}
	return v
}

func main() {
	if len(os.Args) == 4 {
		key := must(crypto.UnmarshalPublicKey(must(hex.DecodeString(os.Args[1]))))
		fmt.Println(must(key.Verify(must(hex.DecodeString(os.Args[2])), must(hex.DecodeString(os.Args[3])))))
		return
	}
	for _, curve := range []elliptic.Curve{elliptic.P224(), elliptic.P256(), elliptic.P384(), elliptic.P521()} {
		seed := sha512.Sum512([]byte(curve.Params().Name))
		size := (curve.Params().BitSize + 7) / 8
		scalar := make([]byte, size)
		copy(scalar[size-min(size, 64):], seed[:])
		scalar[0] &= 0x0f
		if size == 66 {
			scalar[0] = 0
		}
		secret := &ecdsa.PrivateKey{D: new(big.Int).SetBytes(scalar)}
		secret.Curve = curve
		secret.X, secret.Y = curve.ScalarBaseMult(scalar)
		private, public, err := crypto.ECDSAKeyPairFromKey(secret)
		must(0, err)
		fmt.Println(curve.Params().Name, "private", hex.EncodeToString(must(crypto.MarshalPrivateKey(private))))
		fmt.Println(curve.Params().Name, "public", hex.EncodeToString(must(crypto.MarshalPublicKey(public))))
		fmt.Println(curve.Params().Name, "id", must(peer.IDFromPublicKey(public)))
		fmt.Println(curve.Params().Name, "signature", hex.EncodeToString(must(private.Sign([]byte("hello")))))
	}
}
