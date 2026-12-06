//! Test-only signing for the queue fixtures. Production code never signs a
//! feed in Rust: the release tool does that. This module exists so the daemon
//! tests can build dynamic feeds with the same envelope the real signer emits.

use base64::Engine;
use base64::engine::general_purpose::STANDARD as BASE64;
use ml_dsa::{Keypair as _, MlDsa65, SigningKey as MlSigningKey};
use sha2::{Digest, Sha256};
use slh_dsa::{Sha2_256s, SigningKey as SlhSigningKey, signature::Signer as _};

const DOMAIN: &[u8] = b"luna-feed-v1\0";
const ALGORITHM: &str = "ml-dsa-65+slh-dsa-sha2-256s";

pub struct TestSigner {
    ml: MlSigningKey<MlDsa65>,
    slh: SlhSigningKey<Sha2_256s>,
}

fn seed(label: &[u8]) -> [u8; 32] {
    Sha256::digest(label).into()
}

impl TestSigner {
    /// Deterministic key pair for one test fixture family.
    pub fn from_seed(label: &[u8]) -> Self {
        let ml_seed: ml_dsa::Seed = seed(&[label, b"ml-dsa"].concat()).into();
        let sk_seed = seed(&[label, b"slh-sk"].concat());
        let sk_prf = seed(&[label, b"slh-prf"].concat());
        let pk_seed = seed(&[label, b"slh-pk"].concat());
        Self {
            ml: MlSigningKey::<MlDsa65>::from_seed(&ml_seed),
            slh: SlhSigningKey::<Sha2_256s>::slh_keygen_internal(&sk_seed, &sk_prf, &pk_seed),
        }
    }

    fn public_halves(&self) -> (Vec<u8>, Vec<u8>) {
        let ml = self.ml.verifying_key().encode();
        let slh = self.slh.verifying_key().to_bytes();
        (ml.as_slice().to_vec(), slh.as_slice().to_vec())
    }

    pub fn key_id(&self) -> String {
        let (ml, slh) = self.public_halves();
        let mut h = Sha256::new();
        h.update(&ml);
        h.update(&slh);
        format!("{:x}", h.finalize())[..16].to_string()
    }

    pub fn public_key_file(&self) -> String {
        let (ml, slh) = self.public_halves();
        serde_json::json!({
            "v": 1,
            "keys": [{
                "key_id": self.key_id(),
                "ml_dsa": BASE64.encode(ml),
                "slh_dsa": BASE64.encode(slh),
            }]
        })
        .to_string()
    }

    /// Sign the exact feed bytes. Deterministic for tests; the real signer is
    /// randomized.
    pub fn sign(&self, feed: &[u8]) -> Vec<u8> {
        let mut msg = Vec::with_capacity(DOMAIN.len() + feed.len());
        msg.extend_from_slice(DOMAIN);
        msg.extend_from_slice(feed);
        let ml_sig = self
            .ml
            .expanded_key()
            .sign_deterministic(&msg, b"")
            .expect("an empty context is always allowed");
        let slh_sig = self.slh.try_sign(&msg).expect("SLH-DSA sign");
        serde_json::json!({
            "v": 1,
            "alg": ALGORITHM,
            "key_id": self.key_id(),
            "ml_dsa": BASE64.encode(ml_sig.encode()),
            "slh_dsa": BASE64.encode(slh_sig.to_bytes()),
        })
        .to_string()
        .into_bytes()
    }
}
