//! Fail-closed, single-use tool-approval policy model.
//!
//! This is deliberately not wired to CLI/ACP adapters: none currently exposes
//! a verified approval callback that can gate execution. It exists to pin the
//! required policy semantics with isolated mock tests, not to claim protection.
use std::collections::HashMap;
use std::time::{Duration, Instant};

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum Decision {
    Allow,
    Deny,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq)]
enum State {
    Pending { expires: Instant },
    Approved,
    Denied,
    Disconnected,
}

#[derive(Debug, Default)]
pub struct ApprovalGate {
    requests: HashMap<String, State>,
    connected: bool,
}

impl ApprovalGate {
    pub fn connect(&mut self) {
        self.connected = true;
    }

    pub fn request(&mut self, id: &str, ttl: Duration) -> bool {
        if !self.connected || id.is_empty() || self.requests.contains_key(id) {
            return false;
        }
        self.requests.insert(
            id.to_owned(),
            State::Pending {
                expires: Instant::now() + ttl,
            },
        );
        true
    }

    /// Plan approvals intentionally have no API into this tool-call gate.
    pub fn respond(&mut self, id: &str, decision: Decision) -> bool {
        if !self.connected {
            return false;
        }
        let Some(State::Pending { expires }) = self.requests.get(id).copied() else {
            return false;
        };
        if Instant::now() >= expires {
            self.requests.insert(id.to_owned(), State::Denied);
            return false;
        }
        self.requests.insert(
            id.to_owned(),
            match decision {
                Decision::Allow => State::Approved,
                Decision::Deny => State::Denied,
            },
        );
        true
    }

    /// Consumes one approval exactly once. Every other state fails closed.
    pub fn consume(&mut self, id: &str) -> bool {
        if !self.connected {
            return false;
        }
        match self.requests.get(id).copied() {
            Some(State::Approved) => {
                self.requests.insert(id.to_owned(), State::Denied);
                true
            }
            Some(State::Pending { expires }) if Instant::now() >= expires => {
                self.requests.insert(id.to_owned(), State::Denied);
                false
            }
            _ => false,
        }
    }

    pub fn disconnect(&mut self) {
        self.connected = false;
        for state in self.requests.values_mut() {
            if matches!(state, State::Pending { .. } | State::Approved) {
                *state = State::Disconnected;
            }
        }
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn isolated_mock_enforces_single_use_and_fail_closed_states() {
        let mut gate = ApprovalGate::default();
        assert!(!gate.request("unconnected", Duration::from_secs(2)));
        gate.connect();
        assert!(gate.request("allow", Duration::from_secs(2)));
        assert!(gate.respond("allow", Decision::Allow));
        assert!(gate.consume("allow"));
        assert!(!gate.consume("allow"), "a grant is single-use");

        assert!(gate.request("deny", Duration::from_secs(2)));
        assert!(gate.respond("deny", Decision::Deny));
        assert!(!gate.consume("deny"));
        assert!(
            !gate.respond("deny", Decision::Allow),
            "duplicate response cannot upgrade denial"
        );

        assert!(gate.request("expired", Duration::ZERO));
        assert!(!gate.respond("expired", Decision::Allow));
        assert!(!gate.consume("expired"));

        assert!(gate.request("disconnect", Duration::from_secs(2)));
        assert!(gate.respond("disconnect", Decision::Allow));
        gate.disconnect();
        assert!(!gate.consume("disconnect"));
        assert!(!gate.respond("disconnect", Decision::Allow));
    }

    #[test]
    fn plan_approval_does_not_create_tool_authority() {
        let mut gate = ApprovalGate::default();
        gate.connect();
        // Simulating an independently approved plan does not make any tool id consumable.
        assert!(!gate.consume("tool-not-requested"));
        assert!(!gate.respond("tool-not-requested", Decision::Allow));
    }
}
