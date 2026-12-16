//! Local encrypted vault: SQLite storage + in-memory decrypted cache while unlocked.

use std::collections::HashMap;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, params};
use serde::{Deserialize, Serialize};

use crate::account_key::AccountKey;
use crate::crypto::{self, KdfParams, SecretKey, fill_random};
use crate::error::{Error, Result};
use crate::i18n::tr;
use crate::import::ImportOp;
use crate::model::{Item, ItemData, ItemSummary};
use crate::url::match_score;

const SCHEMA_VERSION: i64 = 1;
const BLOB_VERSION: u8 = 1;
const WRAPPED_KEY_LEN: usize = 24 + 32 + 16;
const HISTORY_KEEP: i64 = 10;
pub const TRASH_DAYS: i64 = 30;

pub fn now_ms() -> i64 {
    SystemTime::now().duration_since(UNIX_EPOCH).unwrap().as_millis() as i64
}

/// Account metadata kept in the local database (all safe to store in clear).
#[derive(Debug, Clone, Serialize, Deserialize)]
pub struct AccountMeta {
    pub account_id: String,
    pub email: String,
    pub kdf: KdfParams,
    pub salt: Vec<u8>,
    /// Master key wrapped by the unlock key.
    pub wrapped_mk: Vec<u8>,
    #[serde(default)]
    pub server_url: Option<String>,
}

/// An encrypted record as stored locally and on the sync server.
#[derive(Debug, Clone, PartialEq, Serialize, Deserialize)]
pub struct EncryptedRecord {
    pub id: String,
    /// Empty when `deleted` (tombstone).
    pub blob: Vec<u8>,
    pub updated_at: i64,
    pub deleted: bool,
}

pub struct Vault {
    db: Connection,
    meta: Option<AccountMeta>,
    mk: Option<SecretKey>,
    items: HashMap<String, Item>,
}

impl std::fmt::Debug for Vault {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Vault").field("unlocked", &self.mk.is_some()).finish()
    }
}

fn aad_key(id: &str) -> Vec<u8> {
    format!("100pass/v1/item-key|{id}").into_bytes()
}
fn aad_item(id: &str) -> Vec<u8> {
    format!("100pass/v1/item|{id}").into_bytes()
}
fn aad_mk(account_id: &str) -> Vec<u8> {
    format!("100pass/v1/master-key|{account_id}").into_bytes()
}

impl Vault {
    /// Open (or create the file for) a vault database. The vault starts locked.
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        let db = Connection::open(path)?;
        Self::init_db(db)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init_db(Connection::open_in_memory()?)
    }

    fn init_db(db: Connection) -> Result<Self> {
        db.execute_batch(
            "PRAGMA journal_mode=WAL;
             PRAGMA foreign_keys=ON;
             CREATE TABLE IF NOT EXISTS meta(key TEXT PRIMARY KEY, value TEXT NOT NULL);
             CREATE TABLE IF NOT EXISTS items(
                id TEXT PRIMARY KEY,
                blob BLOB NOT NULL,
                updated_at INTEGER NOT NULL,
                deleted INTEGER NOT NULL DEFAULT 0,
                dirty INTEGER NOT NULL DEFAULT 1,
                server_rev INTEGER NOT NULL DEFAULT 0);
             CREATE TABLE IF NOT EXISTS history(
                seq INTEGER PRIMARY KEY AUTOINCREMENT,
                item_id TEXT NOT NULL,
                blob BLOB NOT NULL,
                saved_at INTEGER NOT NULL);
             CREATE INDEX IF NOT EXISTS history_item ON history(item_id, seq);
             CREATE TABLE IF NOT EXISTS local_cache(name TEXT PRIMARY KEY, blob BLOB NOT NULL);",
        )?;
        db.execute(
            "INSERT OR IGNORE INTO meta(key, value) VALUES('schema', ?1)",
            params![SCHEMA_VERSION.to_string()],
        )?;
        let meta: Option<String> = db
            .query_row("SELECT value FROM meta WHERE key='account'", [], |r| r.get(0))
            .optional()?;
        let meta = meta.map(|s| serde_json::from_str(&s)).transpose()?;
        Ok(Vault { db, meta, mk: None, items: HashMap::new() })
    }

    pub fn is_initialized(&self) -> bool {
        self.meta.is_some()
    }
    pub fn is_unlocked(&self) -> bool {
        self.mk.is_some()
    }
    pub fn account(&self) -> Option<&AccountMeta> {
        self.meta.as_ref()
    }

    /// Create a new account in this (empty) database. Returns the new account key,
    /// which the caller must show to the user and store in the OS keychain.
    pub fn create_account(&mut self, email: &str, password: &str, kdf: KdfParams) -> Result<AccountKey> {
        if self.meta.is_some() {
            return Err(Error::AlreadyInitialized);
        }
        validate_master_password(password)?;
        let ak = AccountKey::generate();
        let mut salt = vec![0u8; 16];
        fill_random(&mut salt);
        let keys = crypto::derive_keys(password, &ak, &salt, kdf)?;
        let mk = SecretKey::random();
        let wrapped_mk = crypto::wrap_key(&keys.unlock, &mk, &aad_mk(ak.account_id()))?;
        let meta = AccountMeta {
            account_id: ak.account_id().to_string(),
            email: email.trim().to_string(),
            kdf,
            salt,
            wrapped_mk,
            server_url: None,
        };
        self.save_meta(&meta)?;
        self.meta = Some(meta);
        self.mk = Some(mk);
        self.items.clear();
        Ok(ak)
    }

    fn save_meta(&self, meta: &AccountMeta) -> Result<()> {
        self.db.execute(
            "INSERT INTO meta(key, value) VALUES('account', ?1)
             ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![serde_json::to_string(meta)?],
        )?;
        Ok(())
    }

    pub fn set_server_url(&mut self, url: Option<String>) -> Result<()> {
        let mut meta = self.meta.clone().ok_or(Error::NotInitialized)?;
        meta.server_url = url;
        self.save_meta(&meta)?;
        self.meta = Some(meta);
        Ok(())
    }

    /// Unlock with master password + account key, then decrypt all items into memory.
    pub fn unlock(&mut self, password: &str, ak: &AccountKey) -> Result<()> {
        let meta = self.meta.as_ref().ok_or(Error::NotInitialized)?;
        if ak.account_id() != meta.account_id {
            return Err(Error::AccountMismatch);
        }
        let keys = crypto::derive_keys(password, ak, &meta.salt, meta.kdf)?;
        let mk = crypto::unwrap_key(&keys.unlock, &meta.wrapped_mk, &aad_mk(&meta.account_id))
            .map_err(|_| Error::WrongPassword)?;
        self.mk = Some(mk);
        if let Err(e) = self.load_items() {
            self.lock();
            return Err(e);
        }
        Ok(())
    }

    /// Lock (forget the plaintext items) but hand the master key to the caller, who keeps it in
    /// memory for a quick unlock (Touch ID / Windows Hello). `None` when it was not unlocked.
    pub fn lock_keep_key(&mut self) -> Option<SecretKey> {
        self.items.clear();
        self.mk.take()
    }

    /// Unlock with a master key kept by [`Vault::lock_keep_key`], then decrypt all items.
    pub fn unlock_with_key(&mut self, mk: SecretKey) -> Result<()> {
        if self.meta.is_none() {
            return Err(Error::NotInitialized);
        }
        self.mk = Some(mk);
        if self.load_items().is_err() {
            self.lock();
            return Err(Error::WrongPassword);
        }
        Ok(())
    }

    /// Forget all keys and plaintext.
    pub fn lock(&mut self) {
        self.mk = None;
        self.items.clear();
    }

    /// Derive the server authentication key (only needed while setting up sync / logging in).
    pub fn auth_key(&self, password: &str, ak: &AccountKey) -> Result<SecretKey> {
        let meta = self.meta.as_ref().ok_or(Error::NotInitialized)?;
        Ok(crypto::derive_keys(password, ak, &meta.salt, meta.kdf)?.auth)
    }

    /// Check the master password without changing state (used before revealing secrets).
    pub fn verify_master_password(&self, password: &str, ak: &AccountKey) -> Result<()> {
        let meta = self.meta.as_ref().ok_or(Error::NotInitialized)?;
        let keys = crypto::derive_keys(password, ak, &meta.salt, meta.kdf)?;
        crypto::unwrap_key(&keys.unlock, &meta.wrapped_mk, &aad_mk(&meta.account_id))
            .map(|_| ())
            .map_err(|_| Error::WrongPassword)
    }

    pub fn change_master_password(&mut self, old: &str, new: &str, ak: &AccountKey) -> Result<()> {
        validate_master_password(new)?;
        let mut meta = self.meta.clone().ok_or(Error::NotInitialized)?;
        let old_keys = crypto::derive_keys(old, ak, &meta.salt, meta.kdf)?;
        let mk = crypto::unwrap_key(&old_keys.unlock, &meta.wrapped_mk, &aad_mk(&meta.account_id))
            .map_err(|_| Error::WrongPassword)?;
        let mut salt = vec![0u8; 16];
        fill_random(&mut salt);
        let new_keys = crypto::derive_keys(new, ak, &salt, meta.kdf)?;
        meta.salt = salt;
        meta.wrapped_mk = crypto::wrap_key(&new_keys.unlock, &mk, &aad_mk(&meta.account_id))?;
        self.save_meta(&meta)?;
        self.meta = Some(meta);
        Ok(())
    }

    fn mk(&self) -> Result<&SecretKey> {
        self.mk.as_ref().ok_or(Error::Locked)
    }

    fn encrypt_item(&self, item: &Item) -> Result<Vec<u8>> {
        let mk = self.mk()?;
        let ik = SecretKey::random();
        let wk = crypto::wrap_key(mk, &ik, &aad_key(&item.id))?;
        debug_assert_eq!(wk.len(), WRAPPED_KEY_LEN);
        let json = zeroize::Zeroizing::new(serde_json::to_vec(item)?);
        let ct = crypto::seal(&ik, &json, &aad_item(&item.id))?;
        let mut blob = Vec::with_capacity(1 + wk.len() + ct.len());
        blob.push(BLOB_VERSION);
        blob.extend_from_slice(&wk);
        blob.extend_from_slice(&ct);
        Ok(blob)
    }

    fn decrypt_item(&self, id: &str, blob: &[u8]) -> Result<Item> {
        let mk = self.mk()?;
        if blob.len() < 1 + WRAPPED_KEY_LEN || blob[0] != BLOB_VERSION {
            return Err(Error::Decrypt);
        }
        let ik = crypto::unwrap_key(mk, &blob[1..1 + WRAPPED_KEY_LEN], &aad_key(id))?;
        let json = zeroize::Zeroizing::new(crypto::open(&ik, &blob[1 + WRAPPED_KEY_LEN..], &aad_item(id))?);
        let item: Item = serde_json::from_slice(&json)?;
        if item.id != id {
            return Err(Error::Decrypt);
        }
        Ok(item)
    }

    fn load_items(&mut self) -> Result<()> {
        let mut stmt = self.db.prepare("SELECT id, blob FROM items WHERE deleted=0")?;
        let rows: Vec<(String, Vec<u8>)> =
            stmt.query_map([], |r| Ok((r.get(0)?, r.get(1)?)))?.collect::<std::result::Result<_, _>>()?;
        drop(stmt);
        let mut items = HashMap::with_capacity(rows.len());
        for (id, blob) in rows {
            let item = self.decrypt_item(&id, &blob)?;
            items.insert(id, item);
        }
        self.items = items;
        Ok(())
    }

    fn write_item(&mut self, item: Item) -> Result<Item> {
        let blob = self.encrypt_item(&item)?;
        self.db.execute(
            "INSERT INTO items(id, blob, updated_at, deleted, dirty) VALUES(?1, ?2, ?3, 0, 1)
             ON CONFLICT(id) DO UPDATE SET blob=excluded.blob, updated_at=excluded.updated_at,
                deleted=0, dirty=1",
            params![item.id, blob, item.updated_at],
        )?;
        self.items.insert(item.id.clone(), item.clone());
        Ok(item)
    }

    fn save_history(&self, id: &str) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        tx.execute(
            "INSERT INTO history(item_id, blob, saved_at) SELECT id, blob, ?2 FROM items WHERE id=?1",
            params![id, now_ms()],
        )?;
        tx.execute(
            "DELETE FROM history WHERE item_id=?1 AND seq NOT IN
               (SELECT seq FROM history WHERE item_id=?1 ORDER BY seq DESC LIMIT ?2)",
            params![id, HISTORY_KEEP],
        )?;
        tx.commit()?;
        Ok(())
    }

    // ---------- item operations ----------

    pub fn create_item(&mut self, data: ItemData) -> Result<Item> {
        self.mk()?;
        let now = now_ms();
        let item = Item {
            id: uuid::Uuid::new_v4().to_string(),
            created_at: now,
            updated_at: now,
            trashed_at: None,
            password_changed_at: if data.password.is_empty() { None } else { Some(now) },
            data: normalize(data),
        };
        self.write_item(item)
    }

    /// Apply an import plan in one SQLite transaction: either every operation is written or
    /// none is, and the in-memory cache only changes after the commit succeeds.
    pub fn apply_import(&mut self, ops: Vec<ImportOp>) -> Result<ImportCounts> {
        self.mk()?;
        let now = now_ms();
        let mut rows: Vec<(Option<Vec<u8>>, Item, Vec<u8>)> = Vec::with_capacity(ops.len());
        for op in ops {
            match op {
                ImportOp::Create(data) => {
                    let item = Item {
                        id: uuid::Uuid::new_v4().to_string(),
                        created_at: now,
                        updated_at: now,
                        trashed_at: None,
                        password_changed_at: if data.password.is_empty() {
                            None
                        } else {
                            Some(now)
                        },
                        data: normalize(data),
                    };
                    let blob = self.encrypt_item(&item)?;
                    rows.push((None, item, blob));
                }
                ImportOp::UpdatePassword { id, password } => {
                    let existing = self.items.get(&id).cloned().ok_or(Error::NotFound)?;
                    // The previous version goes to history, like update_item does.
                    let previous = self.encrypt_item(&existing)?;
                    let mut item = existing;
                    item.data.password = password;
                    item.password_changed_at = Some(now);
                    item.updated_at = now;
                    let blob = self.encrypt_item(&item)?;
                    rows.push((Some(previous), item, blob));
                }
            }
        }
        let tx = self.db.transaction()?;
        for (previous, item, blob) in &rows {
            if let Some(prev) = previous {
                tx.execute(
                    "INSERT INTO history(item_id, blob, saved_at) VALUES(?1, ?2, ?3)",
                    params![item.id, prev, now],
                )?;
                tx.execute(
                    "DELETE FROM history WHERE item_id=?1 AND seq NOT IN
                       (SELECT seq FROM history WHERE item_id=?1 ORDER BY seq DESC LIMIT ?2)",
                    params![item.id, HISTORY_KEEP],
                )?;
            }
            tx.execute(
                "INSERT INTO items(id, blob, updated_at, deleted, dirty) VALUES(?1, ?2, ?3, 0, 1)
                 ON CONFLICT(id) DO UPDATE SET blob=excluded.blob, updated_at=excluded.updated_at,
                    deleted=0, dirty=1",
                params![item.id, blob, item.updated_at],
            )?;
        }
        tx.commit()?;
        let mut counts = ImportCounts::default();
        for (previous, item, _) in rows {
            if previous.is_some() {
                counts.updated += 1;
            } else {
                counts.created += 1;
            }
            self.items.insert(item.id.clone(), item);
        }
        Ok(counts)
    }

    pub fn update_item(&mut self, id: &str, data: ItemData) -> Result<Item> {
        let mut item = self.items.get(id).cloned().ok_or(Error::NotFound)?;
        let data = normalize(data);
        if item.data == data {
            return Ok(item);
        }
        self.save_history(id)?;
        let now = now_ms();
        if item.data.password != data.password {
            item.password_changed_at = Some(now);
        }
        item.data = data;
        item.updated_at = now;
        self.write_item(item)
    }

    pub fn get(&self, id: &str) -> Result<&Item> {
        self.mk()?;
        self.items.get(id).ok_or(Error::NotFound)
    }

    pub fn trash(&mut self, id: &str) -> Result<Item> {
        let mut item = self.items.get(id).cloned().ok_or(Error::NotFound)?;
        let now = now_ms();
        item.trashed_at = Some(now);
        item.updated_at = now;
        self.write_item(item)
    }

    pub fn restore(&mut self, id: &str) -> Result<Item> {
        let mut item = self.items.get(id).cloned().ok_or(Error::NotFound)?;
        item.trashed_at = None;
        item.updated_at = now_ms();
        self.write_item(item)
    }

    /// Permanently delete: leaves a tombstone so other devices delete it too.
    pub fn purge(&mut self, id: &str) -> Result<()> {
        self.mk()?;
        if self.items.remove(id).is_none() {
            return Err(Error::NotFound);
        }
        self.db.execute(
            "UPDATE items SET blob=x'', deleted=1, dirty=1, updated_at=?2 WHERE id=?1",
            params![id, now_ms()],
        )?;
        self.db.execute("DELETE FROM history WHERE item_id=?1", params![id])?;
        Ok(())
    }

    /// Purge everything that has been in the trash longer than `TRASH_DAYS` (or all, if `all`).
    pub fn empty_trash(&mut self, all: bool) -> Result<usize> {
        let cutoff = now_ms() - TRASH_DAYS * 86_400_000;
        let ids: Vec<String> = self
            .items
            .values()
            .filter(|i| i.trashed_at.is_some_and(|t| all || t < cutoff))
            .map(|i| i.id.clone())
            .collect();
        for id in &ids {
            self.purge(id)?;
        }
        Ok(ids.len())
    }

    /// Previous versions, newest first.
    pub fn history(&self, id: &str) -> Result<Vec<Item>> {
        self.mk()?;
        let mut stmt = self.db.prepare("SELECT blob FROM history WHERE item_id=?1 ORDER BY seq DESC")?;
        let blobs: Vec<Vec<u8>> =
            stmt.query_map(params![id], |r| r.get(0))?.collect::<std::result::Result<_, _>>()?;
        blobs.iter().map(|b| self.decrypt_item(id, b)).collect()
    }

    // ---------- queries ----------

    pub fn all_items(&self) -> Result<Vec<&Item>> {
        self.mk()?;
        Ok(self.items.values().collect())
    }

    pub fn list(&self, filter: &ListFilter) -> Result<Vec<ItemSummary>> {
        self.mk()?;
        let q = filter.query.trim().to_lowercase();
        let mut out: Vec<&Item> = self
            .items
            .values()
            .filter(|i| {
                if filter.trash {
                    return i.trashed_at.is_some();
                }
                if i.trashed_at.is_some() {
                    return false;
                }
                if filter.favorites && !i.data.favorite {
                    return false;
                }
                if filter.kind.is_some_and(|k| i.data.kind != k) {
                    return false;
                }
                if filter.tag.as_ref().is_some_and(|t| !i.data.tags.iter().any(|x| x == t)) {
                    return false;
                }
                q.is_empty() || matches_query(i, &q)
            })
            .collect();
        out.sort_by(|a, b| {
            a.data.title.to_lowercase().cmp(&b.data.title.to_lowercase()).then(b.updated_at.cmp(&a.updated_at))
        });
        Ok(out.into_iter().map(Item::summary).collect())
    }

    /// Login items for a page URL, best match first (used by the browser extension).
    pub fn find_for_url(&self, page_url: &str) -> Result<Vec<ItemSummary>> {
        self.mk()?;
        let mut scored: Vec<(u8, &Item)> = self
            .items
            .values()
            .filter(|i| i.trashed_at.is_none())
            .filter_map(|i| {
                let best = i.data.urls.iter().filter_map(|u| match_score(u, page_url)).max()?;
                Some((best, i))
            })
            .collect();
        scored.sort_by(|a, b| b.0.cmp(&a.0).then(b.1.updated_at.cmp(&a.1.updated_at)));
        Ok(scored.into_iter().map(|(_, i)| i.summary()).collect())
    }

    pub fn tags(&self) -> Result<Vec<(String, usize)>> {
        self.mk()?;
        let mut m: HashMap<&str, usize> = HashMap::new();
        for i in self.items.values().filter(|i| i.trashed_at.is_none()) {
            for t in &i.data.tags {
                *m.entry(t).or_default() += 1;
            }
        }
        let mut v: Vec<(String, usize)> = m.into_iter().map(|(k, n)| (k.to_string(), n)).collect();
        v.sort();
        Ok(v)
    }

    /// Rename a tag on every item that has it, trashed ones included (restoring one must not bring
    /// the old name back). If `to` is already a tag, the two merge. Returns how many items changed.
    pub fn rename_tag(&mut self, from: &str, to: &str) -> Result<usize> {
        self.mk()?;
        let to = to.trim();
        validate_tag_name(to)?;
        if from == to {
            return Ok(0);
        }
        self.retag(from, Some(to))
    }

    /// Remove a tag from every item, trashed ones included; the items stay. Returns how many changed.
    pub fn delete_tag(&mut self, tag: &str) -> Result<usize> {
        self.mk()?;
        self.retag(tag, None)
    }

    fn retag(&mut self, from: &str, to: Option<&str>) -> Result<usize> {
        let now = now_ms();
        let mut changed: Vec<Item> =
            self.items.values().filter(|i| i.data.tags.iter().any(|t| t == from)).cloned().collect();
        for item in &mut changed {
            let mut data = std::mem::take(&mut item.data);
            data.tags.retain(|t| t != from);
            data.tags.extend(to.map(str::to_string));
            item.data = normalize(data);
            item.updated_at = now;
        }
        self.write_edits(&changed)?;
        Ok(changed.len())
    }

    /// Save new versions of existing items in one transaction, each stored version going to history
    /// first (as `update_item` does). The cache only changes after the commit.
    fn write_edits(&mut self, items: &[Item]) -> Result<()> {
        let blobs = items.iter().map(|i| self.encrypt_item(i)).collect::<Result<Vec<_>>>()?;
        let now = now_ms();
        let tx = self.db.transaction()?;
        for (item, blob) in items.iter().zip(&blobs) {
            tx.execute(
                "INSERT INTO history(item_id, blob, saved_at) SELECT id, blob, ?2 FROM items WHERE id=?1",
                params![item.id, now],
            )?;
            tx.execute(
                "DELETE FROM history WHERE item_id=?1 AND seq NOT IN
                   (SELECT seq FROM history WHERE item_id=?1 ORDER BY seq DESC LIMIT ?2)",
                params![item.id, HISTORY_KEEP],
            )?;
            tx.execute(
                "INSERT INTO items(id, blob, updated_at, deleted, dirty) VALUES(?1, ?2, ?3, 0, 1)
                 ON CONFLICT(id) DO UPDATE SET blob=excluded.blob, updated_at=excluded.updated_at,
                    deleted=0, dirty=1",
                params![item.id, blob, item.updated_at],
            )?;
        }
        tx.commit()?;
        for item in items {
            self.items.insert(item.id.clone(), item.clone());
        }
        Ok(())
    }

    // ---------- sync support ----------

    /// Local records changed since the last successful push.
    pub fn dirty_records(&self) -> Result<Vec<EncryptedRecord>> {
        let mut stmt = self.db.prepare("SELECT id, blob, updated_at, deleted FROM items WHERE dirty=1")?;
        let rows = stmt
            .query_map([], |r| {
                Ok(EncryptedRecord { id: r.get(0)?, blob: r.get(1)?, updated_at: r.get(2)?, deleted: r.get(3)? })
            })?
            .collect::<std::result::Result<Vec<_>, _>>()?;
        Ok(rows)
    }

    /// Mark records as pushed (only if they haven't changed again since).
    pub fn mark_pushed(&mut self, records: &[(String, i64, i64)]) -> Result<()> {
        let tx = self.db.unchecked_transaction()?;
        for (id, updated_at, rev) in records {
            tx.execute(
                "UPDATE items SET dirty=0, server_rev=?3 WHERE id=?1 AND updated_at=?2",
                params![id, updated_at, rev],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Apply a record from the server. Last writer (by `updated_at`) wins; the losing
    /// local version is kept in history so nothing is silently lost.
    pub fn apply_remote(&mut self, rec: &EncryptedRecord, rev: i64) -> Result<bool> {
        self.mk()?;
        let local: Option<(i64, bool, bool)> = self
            .db
            .query_row("SELECT updated_at, deleted, dirty FROM items WHERE id=?1", params![rec.id], |r| {
                Ok((r.get(0)?, r.get(1)?, r.get(2)?))
            })
            .optional()?;
        if let Some((local_updated, local_deleted, dirty)) = local {
            if dirty && local_updated > rec.updated_at {
                return Ok(false); // our change is newer; it will be pushed
            }
            if !local_deleted && !rec.deleted {
                self.save_history(&rec.id)?;
            }
        }
        if rec.deleted {
            self.items.remove(&rec.id);
            self.db.execute(
                "INSERT INTO items(id, blob, updated_at, deleted, dirty, server_rev) VALUES(?1, x'', ?2, 1, 0, ?3)
                 ON CONFLICT(id) DO UPDATE SET blob=x'', updated_at=?2, deleted=1, dirty=0, server_rev=?3",
                params![rec.id, rec.updated_at, rev],
            )?;
            self.db.execute("DELETE FROM history WHERE item_id=?1", params![rec.id])?;
        } else {
            let item = self.decrypt_item(&rec.id, &rec.blob)?;
            self.db.execute(
                "INSERT INTO items(id, blob, updated_at, deleted, dirty, server_rev) VALUES(?1, ?2, ?3, 0, 0, ?4)
                 ON CONFLICT(id) DO UPDATE SET blob=?2, updated_at=?3, deleted=0, dirty=0, server_rev=?4",
                params![rec.id, rec.blob, rec.updated_at, rev],
            )?;
            self.items.insert(item.id.clone(), item);
        }
        Ok(true)
    }

    pub fn sync_cursor(&self) -> Result<i64> {
        let v: Option<String> =
            self.db.query_row("SELECT value FROM meta WHERE key='cursor'", [], |r| r.get(0)).optional()?;
        Ok(v.and_then(|s| s.parse().ok()).unwrap_or(0))
    }

    pub fn set_sync_cursor(&self, cursor: i64) -> Result<()> {
        self.db.execute(
            "INSERT INTO meta(key, value) VALUES('cursor', ?1) ON CONFLICT(key) DO UPDATE SET value=excluded.value",
            params![cursor.to_string()],
        )?;
        Ok(())
    }

    // ---------- local cache (e.g. website icons) ----------
    // Not synced. Both the key and the value are hidden: the row name is a keyed hash
    // under the master key and the value is sealed with it, so the cache does not reveal
    // which sites the user has accounts on.

    fn cache_name(&self, kind: &str, key: &str) -> Result<String> {
        use hmac::{Hmac, KeyInit, Mac};
        let mut m = <Hmac<sha2::Sha256> as KeyInit>::new_from_slice(self.mk()?.as_bytes())
            .map_err(|_| Error::Crypto("hmac"))?;
        m.update(format!("100pass/v1/local-cache|{kind}|{key}").as_bytes());
        Ok(data_encoding::HEXLOWER.encode(&m.finalize().into_bytes()))
    }

    /// A value stored with [`Vault::put_local_cache`]; `None` if missing or unreadable.
    pub fn get_local_cache(&self, kind: &str, key: &str) -> Result<Option<Vec<u8>>> {
        let name = self.cache_name(kind, key)?;
        let blob: Option<Vec<u8>> = self
            .db
            .query_row("SELECT blob FROM local_cache WHERE name=?1", params![name], |r| r.get(0))
            .optional()?;
        Ok(blob.and_then(|b| crypto::open(self.mk().ok()?, &b, name.as_bytes()).ok()))
    }

    pub fn put_local_cache(&self, kind: &str, key: &str, value: &[u8]) -> Result<()> {
        let name = self.cache_name(kind, key)?;
        let blob = crypto::seal(self.mk()?, value, name.as_bytes())?;
        self.db.execute(
            "INSERT INTO local_cache(name, blob) VALUES(?1, ?2) ON CONFLICT(name) DO UPDATE SET blob=excluded.blob",
            params![name, blob],
        )?;
        Ok(())
    }

    /// Replace the local account metadata with the copy from the server (signing in on a new computer).
    pub fn adopt_account(&mut self, meta: AccountMeta) -> Result<()> {
        if self.meta.is_some() {
            return Err(Error::AlreadyInitialized);
        }
        self.save_meta(&meta)?;
        self.meta = Some(meta);
        Ok(())
    }
}

/// Counts returned by `apply_import`.
#[derive(Debug, Default, Clone, Copy, PartialEq, Eq)]
pub struct ImportCounts {
    pub created: usize,
    pub updated: usize,
}

#[derive(Debug, Default, Clone, Serialize, Deserialize)]
#[serde(default)]
pub struct ListFilter {
    pub query: String,
    pub kind: Option<crate::model::ItemKind>,
    pub tag: Option<String>,
    pub favorites: bool,
    pub trash: bool,
}

fn matches_query(i: &Item, q: &str) -> bool {
    let d = &i.data;
    q.split_whitespace().all(|w| {
        d.title.to_lowercase().contains(w)
            || d.username.to_lowercase().contains(w)
            || d.urls.iter().any(|u| u.to_lowercase().contains(w))
            || d.tags.iter().any(|t| t.to_lowercase().contains(w))
            || d.notes.to_lowercase().contains(w)
            || d.fields.iter().any(|f| !f.secret && f.value.to_lowercase().contains(w))
    })
}

fn normalize(mut d: ItemData) -> ItemData {
    d.title = d.title.trim().to_string();
    d.urls = d.urls.into_iter().map(|u| u.trim().to_string()).filter(|u| !u.is_empty()).collect();
    let mut tags: Vec<String> = d.tags.into_iter().map(|t| t.trim().to_string()).filter(|t| !t.is_empty()).collect();
    tags.sort();
    tags.dedup();
    d.tags = tags;
    d.totp = d.totp.trim().to_string();
    d
}

/// A tag name the item editor can keep: not empty, and no comma (the tag box splits at commas).
fn validate_tag_name(name: &str) -> Result<()> {
    if name.is_empty() {
        return Err(Error::Invalid(tr("标签名不能为空", "The tag name cannot be empty", "タグ名を入力してください").into()));
    }
    if name.contains([',', '，']) {
        return Err(Error::Invalid(
            tr("标签名里不能有逗号", "A tag name cannot contain a comma", "タグ名にカンマは使えません").into(),
        ));
    }
    Ok(())
}

pub fn validate_master_password(pw: &str) -> Result<()> {
    if pw.chars().count() < 8 {
        return Err(Error::Invalid("master password must be at least 8 characters".into()));
    }
    Ok(())
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::model::ItemKind;

    fn login(title: &str, user: &str, pw: &str, url: &str) -> ItemData {
        ItemData {
            kind: ItemKind::Login,
            title: title.into(),
            username: user.into(),
            password: pw.into(),
            urls: vec![url.into()],
            ..Default::default()
        }
    }

    #[test]
    fn quick_key_roundtrip() {
        let dir = tempfile::tempdir().unwrap();
        let mut v = Vault::open(dir.path().join("v.db")).unwrap();
        v.create_account("a@b.c", "correct horse", KdfParams::insecure_for_tests()).unwrap();
        let id = v.create_item(login("GitHub", "scott", "pw1", "https://github.com")).unwrap().id;
        let mk = v.lock_keep_key().expect("unlocked vault gives its key");
        assert!(!v.is_unlocked());
        assert!(matches!(v.get(&id), Err(Error::Locked)));
        assert!(v.lock_keep_key().is_none());
        v.unlock_with_key(mk).unwrap();
        assert_eq!(v.get(&id).unwrap().data.password, "pw1");
        // A key from somewhere else must not open it.
        v.lock();
        assert!(matches!(v.unlock_with_key(SecretKey::random()), Err(Error::WrongPassword)));
        assert!(!v.is_unlocked());
    }

    #[test]
    fn create_unlock_crud_history_trash() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v.db");
        let ak;
        let id;
        {
            let mut v = Vault::open(&path).unwrap();
            ak = v.create_account("a@b.c", "correct horse", KdfParams::insecure_for_tests()).unwrap();
            id = v.create_item(login("GitHub", "scott", "pw1", "https://github.com/login")).unwrap().id;
            v.update_item(&id, login("GitHub", "scott", "pw2", "https://github.com/login")).unwrap();
        }
        // Plaintext must not be on disk.
        let raw = std::fs::read(&path).unwrap();
        assert!(!raw.windows(6).any(|w| w == b"GitHub"));

        let mut v = Vault::open(&path).unwrap();
        assert!(v.is_initialized() && !v.is_unlocked());
        assert!(matches!(v.list(&ListFilter::default()), Err(Error::Locked)));
        assert!(matches!(v.unlock("wrong password", &ak), Err(Error::WrongPassword)));
        assert!(matches!(v.unlock("correct horse", &AccountKey::generate()), Err(Error::AccountMismatch)));
        v.unlock("correct horse", &ak).unwrap();
        assert_eq!(v.get(&id).unwrap().data.password, "pw2");
        let h = v.history(&id).unwrap();
        assert_eq!(h.len(), 1);
        assert_eq!(h[0].data.password, "pw1");

        assert_eq!(v.find_for_url("https://github.com/settings").unwrap().len(), 1);
        assert_eq!(v.find_for_url("https://gitlab.com/").unwrap().len(), 0);
        assert_eq!(v.list(&ListFilter { query: "scott".into(), ..Default::default() }).unwrap().len(), 1);

        v.trash(&id).unwrap();
        assert_eq!(v.list(&ListFilter::default()).unwrap().len(), 0);
        assert_eq!(v.list(&ListFilter { trash: true, ..Default::default() }).unwrap().len(), 1);
        v.restore(&id).unwrap();
        v.purge(&id).unwrap();
        assert!(v.get(&id).is_err());
        assert_eq!(v.dirty_records().unwrap().iter().filter(|r| r.deleted).count(), 1);

        v.lock();
        assert!(v.get(&id).is_err());
    }

    #[test]
    fn local_cache_is_encrypted_and_locked() {
        let dir = tempfile::tempdir().unwrap();
        let path = dir.path().join("v.db");
        let mut v = Vault::open(&path).unwrap();
        let ak = v.create_account("", "correct horse", KdfParams::insecure_for_tests()).unwrap();
        assert_eq!(v.get_local_cache("icon", "github.com").unwrap(), None);
        v.put_local_cache("icon", "github.com", b"icon-bytes-1").unwrap();
        v.put_local_cache("icon", "github.com", b"icon-bytes-2").unwrap();
        assert_eq!(v.get_local_cache("icon", "github.com").unwrap().as_deref(), Some(&b"icon-bytes-2"[..]));
        assert_eq!(v.get_local_cache("icon", "gitlab.com").unwrap(), None);
        drop(v);
        let raw = std::fs::read(&path).unwrap();
        assert!(!raw.windows(10).any(|w| w == b"github.com"), "host name must not be on disk");
        assert!(!raw.windows(10).any(|w| w == b"icon-bytes"), "value must not be on disk");

        let mut v = Vault::open(&path).unwrap();
        assert!(matches!(v.get_local_cache("icon", "github.com"), Err(Error::Locked)));
        v.unlock("correct horse", &ak).unwrap();
        assert_eq!(v.get_local_cache("icon", "github.com").unwrap().as_deref(), Some(&b"icon-bytes-2"[..]));
    }

    #[test]
    fn change_master_password_keeps_items() {
        let mut v = Vault::open_in_memory().unwrap();
        let ak = v.create_account("", "old password", KdfParams::insecure_for_tests()).unwrap();
        let id = v.create_item(login("x", "u", "p", "a.com")).unwrap().id;
        v.change_master_password("old password", "new password", &ak).unwrap();
        v.lock();
        assert!(v.unlock("old password", &ak).is_err());
        v.unlock("new password", &ak).unwrap();
        assert_eq!(v.get(&id).unwrap().data.password, "p");
    }

    #[test]
    fn apply_import_creates_updates_with_history_and_is_all_or_nothing() {
        use crate::import::ImportOp;
        let mut v = Vault::open_in_memory().unwrap();
        let ak = v
            .create_account("", "password1", KdfParams::insecure_for_tests())
            .unwrap();
        let existing = v
            .create_item(login("GitHub", "scott", "old", "github.com"))
            .unwrap()
            .id;

        // A failing batch (unknown id) must leave nothing behind, neither in the DB nor in memory.
        let bad = vec![
            ImportOp::Create(login("New", "a", "b", "new.example")),
            ImportOp::UpdatePassword {
                id: "missing".into(),
                password: "x".into(),
            },
        ];
        assert!(matches!(v.apply_import(bad), Err(Error::NotFound)));
        assert_eq!(v.all_items().unwrap().len(), 1);

        let ok = vec![
            ImportOp::Create(login("New", "a", "b", "new.example")),
            ImportOp::UpdatePassword {
                id: existing.clone(),
                password: "new".into(),
            },
        ];
        let counts = v.apply_import(ok).unwrap();
        assert_eq!(
            counts,
            ImportCounts {
                created: 1,
                updated: 1
            }
        );
        assert_eq!(v.get(&existing).unwrap().data.password, "new");
        assert_eq!(v.history(&existing).unwrap()[0].data.password, "old");
        v.lock();
        v.unlock("password1", &ak).unwrap();
        assert_eq!(v.all_items().unwrap().len(), 2, "batch is persisted");
    }

    fn tagged(title: &str, tags: &[&str]) -> ItemData {
        ItemData { title: title.into(), tags: tags.iter().map(|t| t.to_string()).collect(), ..Default::default() }
    }

    #[test]
    fn rename_tag_changes_every_item_including_trash_and_merges_into_existing() {
        let mut v = Vault::open_in_memory().unwrap();
        let ak = v.create_account("", "password1", KdfParams::insecure_for_tests()).unwrap();
        let a = v.create_item(tagged("A", &["工作", "导入自 其他 CSV / JSON"])).unwrap().id;
        let b = v.create_item(tagged("B", &["导入自 其他 CSV / JSON"])).unwrap().id;
        let c = v.create_item(tagged("C", &["资讯发布"])).unwrap().id;
        let d = v.create_item(tagged("D", &["导入自 其他 CSV / JSON"])).unwrap().id;
        v.trash(&d).unwrap();

        // "工作" already exists: the imported tag merges into it (A ends up with it once).
        assert_eq!(v.rename_tag("导入自 其他 CSV / JSON", " 工作 ").unwrap(), 3);
        assert_eq!(v.get(&a).unwrap().data.tags, vec!["工作"]);
        assert_eq!(v.get(&b).unwrap().data.tags, vec!["工作"]);
        assert_eq!(v.get(&c).unwrap().data.tags, vec!["资讯发布"]);
        assert_eq!(v.get(&d).unwrap().data.tags, vec!["工作"], "restoring a trashed item must not bring the old name back");
        assert_eq!(v.tags().unwrap(), vec![("工作".to_string(), 2), ("资讯发布".to_string(), 1)]);
        // Like any edit: the previous version is kept, and the change is persisted.
        assert_eq!(v.history(&b).unwrap()[0].data.tags, vec!["导入自 其他 CSV / JSON"]);
        assert!(v.history(&c).unwrap().is_empty(), "items without the tag are not touched");
        v.lock();
        v.unlock("password1", &ak).unwrap();
        assert_eq!(v.get(&b).unwrap().data.tags, vec!["工作"]);
    }

    #[test]
    fn delete_tag_removes_it_from_items_but_keeps_the_items() {
        let mut v = Vault::open_in_memory().unwrap();
        v.create_account("", "password1", KdfParams::insecure_for_tests()).unwrap();
        let a = v.create_item(tagged("A", &["视频发布", "工作"])).unwrap().id;
        let b = v.create_item(tagged("B", &["视频发布"])).unwrap().id;
        assert_eq!(v.delete_tag("视频发布").unwrap(), 2);
        assert_eq!(v.get(&a).unwrap().data.tags, vec!["工作"]);
        assert!(v.get(&b).unwrap().data.tags.is_empty());
        assert_eq!(v.tags().unwrap(), vec![("工作".to_string(), 1)]);
        assert_eq!(v.delete_tag("视频发布").unwrap(), 0, "a tag nobody has changes nothing");
    }

    #[test]
    fn rename_tag_rejects_names_the_editor_cannot_keep_and_changes_nothing() {
        let mut v = Vault::open_in_memory().unwrap();
        v.create_account("", "password1", KdfParams::insecure_for_tests()).unwrap();
        let a = v.create_item(tagged("A", &["工作"])).unwrap().id;
        // The editor splits tags at commas, so a name with one would fall apart on the next save.
        for bad in ["", "   ", "工作, 生活", "工作，生活"] {
            assert!(matches!(v.rename_tag("工作", bad), Err(Error::Invalid(_))), "{bad:?}");
        }
        assert_eq!(v.get(&a).unwrap().data.tags, vec!["工作"]);
        assert!(v.history(&a).unwrap().is_empty());
        assert_eq!(v.rename_tag("工作", "工作").unwrap(), 0, "same name: nothing to do");
        v.lock();
        assert!(matches!(v.rename_tag("工作", "生活"), Err(Error::Locked)));
        assert!(matches!(v.delete_tag("工作"), Err(Error::Locked)));
    }

    #[test]
    fn tampered_blob_is_rejected() {
        let mut v = Vault::open_in_memory().unwrap();
        let ak = v.create_account("", "password1", KdfParams::insecure_for_tests()).unwrap();
        let a = v.create_item(login("a", "u", "p", "a.com")).unwrap().id;
        let b = v.create_item(login("b", "u", "p", "b.com")).unwrap().id;
        // Swap ciphertexts between two items: AAD binding must catch it.
        v.db.execute(
            "UPDATE items SET blob=(SELECT blob FROM items WHERE id=?2) WHERE id=?1",
            params![a, b],
        )
        .unwrap();
        v.lock();
        assert!(v.unlock("password1", &ak).is_err());
        assert!(!v.is_unlocked());
    }
}
