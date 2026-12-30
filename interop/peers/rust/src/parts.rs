// Partial messages with the parts of interop/README.md: eight of 512 bytes in a group, a byte of bits as
// metadata, and as parts such a byte with the parts it names behind it.
use libp2p::{gossipsub, PeerId};
use gossipsub::partial_messages::{Metadata, Partial, PartialAction, PartialError};
use serde_json::json;

const PART: usize = 512;

fn pack(mask: u8) -> Vec<u8> {
    let mut out = vec![mask];
    for i in 0..8 {
        if mask >> i & 1 == 1 { out.extend(std::iter::repeat(i as u8 + 1).take(PART)) }
    }
    out
}

#[derive(Debug)]
struct Meta([u8; 1]);

impl Metadata for Meta {
    fn as_slice(&self) -> &[u8] { &self.0 }
    fn update(&mut self, data: &[u8]) -> Result<bool, PartialError> {
        let [m] = data else { return Err(PartialError::InvalidFormat) };
        let old = self.0[0];
        self.0[0] |= m;
        Ok(self.0[0] != old)
    }
}

struct Held(u8);

impl Partial for Held {
    fn group_id(&self) -> Vec<u8> { b"group".to_vec() }
    fn metadata(&self) -> Box<dyn Metadata> { Box::new(Meta([self.0])) }
    fn partial_action_from_metadata(&self, _: PeerId, metadata: Option<&[u8]>) -> Result<PartialAction, PartialError> {
        let theirs = match metadata {
            None => return Ok(PartialAction { need: true, send: None }),
            Some([m]) => *m,
            Some(_) => return Err(PartialError::InvalidFormat),
        };
        let give = self.0 & !theirs;
        let send = (give != 0).then(|| (pack(give), Box::new(Meta([theirs | give])) as Box<dyn Metadata>));
        Ok(PartialAction { need: theirs & !self.0 != 0, send })
    }
}

pub struct Own { have: u8, pub on: bool }

impl Own {
    pub fn new(have: u8, on: bool) -> Self { Own { have, on } }
    pub fn publish(&self, g: &mut gossipsub::Behaviour, topic: &gossipsub::IdentTopic) {
        if self.on { let _ = g.publish_partial(topic.hash(), Held(self.have)); }
    }
    /// Whether there was anything new in it.
    pub fn take(&mut self, from: PeerId, body: &[u8]) -> bool {
        if body.is_empty() || body != pack(body[0]) {
            super::emit("error", json!({"stage": "parts", "message": "wrong bytes", "peer": from.to_string()}));
            return false;
        }
        let new = body[0] & !self.have != 0;
        self.have |= body[0];
        super::emit("parts", json!({"peer": from.to_string(), "got": body[0], "have": self.have}));
        new
    }
}
