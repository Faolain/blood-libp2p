package main

import (
	"context"

	pubsub "github.com/libp2p/go-libp2p-pubsub"
	namesys "github.com/libp2p/go-libp2p-pubsub-router"
	"github.com/libp2p/go-libp2p/core/host"
)

// startFetch gives go's only implementation of /libp2p/fetch/0.0.1, which kubo uses for IPNS over pubsub. It can't be had by itself:
// it answers for the values in the store, and asks peers that join the topic of a key that is wanted.
func startFetch(ctx context.Context, h host.Host) (*namesys.PubsubValueStore, error) {
	ps, err := pubsub.NewGossipSub(ctx, h)
	if err != nil {
		return nil, err
	}
	return namesys.NewPubsubValueStore(ctx, h, ps, anyValue{})
}
