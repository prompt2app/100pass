use thiserror::Error;

#[derive(Debug, Error)]
pub enum Error {
    #[error("vault is locked")]
    Locked,
    #[error("wrong master password or account key")]
    WrongPassword,
    #[error("invalid account key")]
    InvalidAccountKey,
    #[error("account key belongs to a different account")]
    AccountMismatch,
    #[error("vault already exists")]
    AlreadyInitialized,
    #[error("vault not initialized")]
    NotInitialized,
    #[error("item not found")]
    NotFound,
    #[error("decryption failed")]
    Decrypt,
    #[error("crypto error: {0}")]
    Crypto(&'static str),
    #[error("database error: {0}")]
    Db(#[from] rusqlite::Error),
    #[error("data error: {0}")]
    Json(#[from] serde_json::Error),
    #[error("import error: {0}")]
    Import(String),
    #[error("invalid input: {0}")]
    Invalid(String),
}

pub type Result<T> = std::result::Result<T, Error>;
