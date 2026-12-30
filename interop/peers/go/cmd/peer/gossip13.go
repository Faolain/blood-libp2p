package main

// gossipsub 1.3: which versions to speak, the test extension, and partial messages. The parts are those of
// interop/README.md: eight of 512 bytes in a group, a byte of bits as metadata, and as parts such a byte
// with the parts it names behind it.

import (
	"bytes"
	"context"
	"errors"
	"io"
	"iter"
	"log/slog"
	"strings"
	"time"

	pubsub "github.com/libp2p/go-libp2p-pubsub"
	"github.com/libp2p/go-libp2p-pubsub/partialmessages"
	pubsubpb "github.com/libp2p/go-libp2p-pubsub/pb"
	"github.com/libp2p/go-libp2p/core/peer"
	"github.com/libp2p/go-libp2p/core/protocol"
)

type gossipSettings struct {
	versions, parts    string
	have, test, settle int
}

var gs gossipSettings

const partBytes = 512

var group = []byte("group")

func pack(mask byte) []byte {
	out := []byte{mask}
	for i := byte(0); i < 8; i++ {
		if mask>>i&1 == 1 {
			out = append(out, bytes.Repeat([]byte{i + 1}, partBytes)...)
		}
	}
	return out
}

// view is what we know of a peer: the parts it has, if it has said so, and what we last told it.
type view struct {
	has, told     byte
	known, spoken bool
}

type gained struct {
	from peer.ID
	mask byte
}

type parts struct {
	topic string
	have  byte
	in    chan gained
	poke  chan struct{}
}

func (gs gossipSettings) options(topic string) ([]pubsub.Option, []pubsub.TopicOpt, *parts, error) {
	opts := []pubsub.Option{pubsub.WithRawTracer(tracer{})}
	if gs.versions != "" {
		ids := []protocol.ID{}
		for _, v := range strings.Split(gs.versions, ",") {
			ids = append(ids, protocol.ID("/meshsub/"+v+".0"))
		}
		opts = append(opts, pubsub.WithGossipSubProtocols(ids, pubsub.GossipSubDefaultFeatures))
	}
	if gs.test == 1 {
		// It calls this for every RPC, whether or not it has the extension's message, so the tracer looks.
		opts = append(opts, pubsub.WithTestExtension(pubsub.TestExtensionConfig{OnReceiveTestExtension: func(peer.ID) {}}))
	}
	if gs.parts == "" {
		return opts, nil, nil, nil
	}
	p := &parts{topic: topic, have: byte(gs.have), in: make(chan gained, 1024), poke: make(chan struct{}, 1)}
	opts = append(opts, pubsub.WithPartialMessagesExtension(&partialmessages.PartialMessagesExtension[view]{
		Logger:             slog.New(slog.NewTextHandler(io.Discard, nil)),
		GroupTTLByHeatbeat: 5,
		OnEmitGossip:       func(string, []byte, []peer.ID, map[peer.ID]view) { p.nudge() },
		OnIncomingRPC:      p.incoming,
	}))
	switch gs.parts {
	case "requests":
		return opts, []pubsub.TopicOpt{pubsub.RequestPartialMessages()}, p, nil
	case "supports":
		return opts, []pubsub.TopicOpt{pubsub.SupportsPartialMessages()}, p, nil
	}
	return nil, nil, nil, errors.New("--parts needs supports or requests")
}

func (p *parts) nudge() {
	select {
	case p.poke <- struct{}{}:
	default:
	}
}

func (p *parts) incoming(from peer.ID, peers map[peer.ID]view, rpc *pubsubpb.PartialMessagesExtension) error {
	v := peers[from]
	if m := rpc.GetPartsMetadata(); len(m) == 1 {
		v.has, v.known = m[0], true
	}
	if b := rpc.GetPartialMessage(); len(b) > 0 {
		if !bytes.Equal(b, pack(b[0])) {
			emit("error", "stage", "parts", "message", "wrong bytes", "peer", from.String())
			return nil
		}
		v.has |= b[0]
		p.in <- gained{from, b[0]}
	}
	peers[from] = v
	p.nudge()
	return nil
}

func (p *parts) publish(ps *pubsub.PubSub) {
	have := p.have
	err := pubsub.PublishPartial(ps, p.topic, group, func(peers map[peer.ID]view, wants func(peer.ID) bool) iter.Seq2[peer.ID, partialmessages.PublishAction] {
		return func(yield func(peer.ID, partialmessages.PublishAction) bool) {
			for id, v := range peers {
				a := partialmessages.PublishAction{}
				if v.known && wants(id) && have&^v.has != 0 {
					a.EncodedPartialMessage = pack(have &^ v.has)
					v.has |= have
				}
				if !v.spoken || v.told != have {
					a.EncodedPartsMetadata = []byte{have}
					v.spoken, v.told = true, have
				}
				peers[id] = v
				if !yield(id, a) {
					return
				}
			}
		}
	})
	if err != nil {
		emit("error", "stage", "parts", "message", err.Error())
	}
}

func (p *parts) run(ctx context.Context, ps *pubsub.PubSub, settle time.Duration) {
	time.Sleep(settle)
	tick := time.NewTicker(time.Second)
	defer tick.Stop()
	for {
		p.publish(ps)
		select {
		case <-ctx.Done():
			return
		case g := <-p.in:
			p.have |= g.mask
			emit("parts", "peer", g.from.String(), "got", g.mask, "have", p.have)
		case <-p.poke:
		case <-tick.C:
		}
	}
}

// tracer reports the version agreed with each peer, and the test extension's message.
type tracer struct{}

func (tracer) OnNewOutboundStream(p peer.ID, proto protocol.ID) {
	emit("gossip", "peer", p.String(), "protocol", string(proto))
}

func (tracer) RecvRPC(rpc *pubsub.RPC) {
	if rpc.TestExtension != nil {
		emit("test_extension", "peer", rpc.From().String())
	}
}
func (tracer) OnClosedOutboundStream(peer.ID)                         {}
func (tracer) Join(string)                                            {}
func (tracer) Leave(string)                                           {}
func (tracer) Graft(peer.ID, string)                                  {}
func (tracer) Prune(peer.ID, string)                                  {}
func (tracer) ValidateMessage(*pubsub.Message)                        {}
func (tracer) DeliverMessage(*pubsub.Message)                         {}
func (tracer) RejectMessage(*pubsub.Message, string)                  {}
func (tracer) DuplicateMessage(*pubsub.Message)                       {}
func (tracer) ThrottlePeer(peer.ID)                                   {}
func (tracer) SendRPC(*pubsub.RPC, peer.ID)                           {}
func (tracer) SendRPCCompleted(*pubsub.RPC, peer.ID, time.Duration)   {}
func (tracer) DropRPC(*pubsub.RPC, peer.ID)                           {}
func (tracer) UndeliverableMessage(*pubsub.Message)                   {}
