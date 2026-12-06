//! 100pass (百密) vault core: keys, encryption, local storage and password tools.
//! Plaintext only exists in memory while the vault is unlocked.

pub mod account_key;
pub mod audit;
pub mod crypto;
pub mod error;
pub mod generator;
pub mod i18n;
pub mod import;
pub mod ipc;
pub mod model;
pub mod totp;
pub mod url;
pub mod vault;

pub use account_key::AccountKey;
pub use crypto::KdfParams;
pub use error::{Error, Result};
pub use model::{Field, Item, ItemData, ItemKind, ItemSummary};
pub use vault::{ImportCounts, ListFilter, Vault};
