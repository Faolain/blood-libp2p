// pbtrace reads trace files with go-libp2p-pubsub's own types, and prints how many events of each type each has, with
// what they say. It fails if one can't be read to its end.
package main

import (
	"bufio"
	"encoding/binary"
	"encoding/json"
	"errors"
	"fmt"
	"io"
	"os"

	pb "github.com/libp2p/go-libp2p-pubsub/pb"
	"github.com/libp2p/go-libp2p/core/peer"
	"google.golang.org/protobuf/proto"
)

type summary struct {
	File   string
	Peer   string
	Events map[string]int
	// IDs of messages by what became of them
	Published, Delivered []string
	// By reason and sender
	Rejected             map[string]int
	First, Last          int64
	Topics               map[string]bool
}

func read(name string) (*summary, error) {
	f, err := os.Open(name)
	if err != nil {
		return nil, err
	}
	defer f.Close()
	r, s := bufio.NewReader(f), &summary{File: name, Events: map[string]int{}, Rejected: map[string]int{}, Topics: map[string]bool{}}
	for {
		n, err := binary.ReadUvarint(r)
		if errors.Is(err, io.EOF) {
			return s, nil
		}
		if err != nil {
			return nil, err
		}
		raw := make([]byte, n)
		if _, err := io.ReadFull(r, raw); err != nil {
			return nil, err
		}
		var e pb.TraceEvent
		if err := proto.Unmarshal(raw, &e); err != nil {
			return nil, err
		}
		if len(e.ProtoReflect().GetUnknown()) > 0 {
			return nil, fmt.Errorf("unknown fields in %v", &e)
		}
		id, err := peer.IDFromBytes(e.PeerID)
		if err != nil {
			return nil, err
		}
		s.Peer = id.String()
		s.Events[e.GetType().String()]++
		if s.First == 0 {
			s.First = e.GetTimestamp()
		}
		s.Last = e.GetTimestamp()
		missing := false
		switch e.GetType() {
		case pb.TraceEvent_PUBLISH_MESSAGE:
			s.Published = append(s.Published, fmt.Sprintf("%x", e.PublishMessage.MessageID))
		case pb.TraceEvent_REJECT_MESSAGE:
			var from peer.ID
			from, err = peer.IDFromBytes(e.RejectMessage.ReceivedFrom)
			s.Rejected[e.RejectMessage.GetReason()+", from "+from.String()]++
		case pb.TraceEvent_DUPLICATE_MESSAGE:
			missing = e.DuplicateMessage == nil
		case pb.TraceEvent_DELIVER_MESSAGE:
			s.Delivered = append(s.Delivered, fmt.Sprintf("%x", e.DeliverMessage.MessageID))
			_, err = peer.IDFromBytes(e.DeliverMessage.ReceivedFrom)
		case pb.TraceEvent_ON_NEW_OUTBOUND_STREAM:
			_, err = peer.IDFromBytes(e.OnNewOutboundStream.PeerID)
		case pb.TraceEvent_ON_CLOSED_OUTBOUND_STREAM:
			_, err = peer.IDFromBytes(e.OnClosedOutboundStream.PeerID)
		case pb.TraceEvent_RECV_RPC:
			missing = e.RecvRPC.GetMeta() == nil
		case pb.TraceEvent_SEND_RPC:
			missing = e.SendRPC.GetMeta() == nil
		case pb.TraceEvent_DROP_RPC:
			missing = e.DropRPC.GetMeta() == nil
		case pb.TraceEvent_JOIN:
			s.Topics[e.Join.GetTopic()] = true
		case pb.TraceEvent_LEAVE:
			s.Topics[e.Leave.GetTopic()] = false
		case pb.TraceEvent_GRAFT:
			missing = e.Graft.GetTopic() == ""
		case pb.TraceEvent_PRUNE:
			missing = e.Prune.GetTopic() == ""
		}
		if err == nil && missing {
			err = fmt.Errorf("%v lacks its body", e.GetType())
		}
		if err != nil {
			return nil, err
		}
	}
}

func main() {
	for _, name := range os.Args[1:] {
		s, err := read(name)
		if err != nil {
			fmt.Fprintln(os.Stderr, name, err)
			os.Exit(1)
		}
		out, _ := json.Marshal(s)
		fmt.Println(string(out))
	}
}
