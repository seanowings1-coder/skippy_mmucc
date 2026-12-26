use candid::{CandidType, Decode, Deserialize, Encode, Principal};
use ic_cdk::{init, post_upgrade, query, update};
use ic_stable_structures::memory_manager::{MemoryId, MemoryManager, VirtualMemory};
use ic_stable_structures::storable::Bound;
use ic_stable_structures::{DefaultMemoryImpl, StableBTreeMap, StableCell, Storable};
use std::borrow::Cow;
use std::cell::{Cell, RefCell};
use std::collections::HashMap;

type Memory = VirtualMemory<DefaultMemoryImpl>;

// Manual excerpts can run long (full sections of a reference manual), so give
// Storable a generous bound rather than the structures' default of a few hundred bytes.
const BUCKET_PAGES: u16 = 16;

const MANUAL_SECTIONS_MEMORY_ID: MemoryId = MemoryId::new(0);
const NEXT_ID_MEMORY_ID: MemoryId = MemoryId::new(1);
const COMMANDER_PRINCIPAL_MEMORY_ID: MemoryId = MemoryId::new(2);
const PARTNER_PRINCIPAL_MEMORY_ID: MemoryId = MemoryId::new(3);
const HISTORY_MEMORY_ID: MemoryId = MemoryId::new(4);
const PERSONA_PROFILES_MEMORY_ID: MemoryId = MemoryId::new(5);
const WORKSPACES_MEMORY_ID: MemoryId = MemoryId::new(6);
const COURIER_QUEUE_MEMORY_ID: MemoryId = MemoryId::new(7);
const EMERGENCY_EVENTS_MEMORY_ID: MemoryId = MemoryId::new(8);
const EMERGENCY_AUDIO_MEMORY_ID: MemoryId = MemoryId::new(9);
const EVOLUTION_PROFILES_MEMORY_ID: MemoryId = MemoryId::new(10);
const EVOLUTION_LOG_MEMORY_ID: MemoryId = MemoryId::new(11);
// Master Fuel Pump (Pillar 21) — backend holds cycles and auto-tops-up frontend.
// MemoryId 12 is reserved for this; never renumber or reuse any slot.
const FRONTEND_CANISTER_ID_MEMORY_ID: MemoryId = MemoryId::new(12);
// Pillar 22 (Generated Artifacts) — anything Skippy creates (karaoke songs,
// workspace exports, Project Briefs) that the user wants saved beyond a
// one-off browser download. 13 is the next free slot; never renumber/reuse.
const GENERATED_ARTIFACTS_MEMORY_ID: MemoryId = MemoryId::new(13);
// Pillar 22 follow-up (2026-07-13) — chunked artifact bytes, split out of
// GeneratedArtifact itself once a real user need (large document uploads,
// full-length karaoke songs) made the single-blob-per-call design too small
// for anything past ~1.8MB. 14 is the next free slot.
const ARTIFACT_CHUNKS_MEMORY_ID: MemoryId = MemoryId::new(14);
// Pillar 23 (Contacts) — durable per-owner address book so voice can resolve
// "email the plumber" to a real address without ever having to dictate one.
// 15 is the next free slot; never renumber/reuse.
const CONTACTS_MEMORY_ID: MemoryId = MemoryId::new(15);
// Pillar 16 (Tactical Roster) migration off localStorage, 2026-07-18 — was
// browser-local only (survived nothing: PWA reinstalls, site-data clears,
// device switches all lost it). Owner-only, no sharing (unlike Contacts) —
// this was never designed with cross-Principal visibility in mind and
// nothing asked for it. 16 is the next free slot; never renumber/reuse.
const ROSTER_PROFILES_MEMORY_ID: MemoryId = MemoryId::new(16);
// Pillar 24 (Long-Term Memory), 2026-07-20 — before this, append_turn's
// drain() past MAX_HISTORY_MESSAGES silently discarded anything that aged
// out of the rolling window, with no recovery path (confirmed 2026-07-19:
// archive_workspace preserves nothing beyond it either). This store catches
// those messages instead of dropping them. 17 is the next free slot; never
// renumber/reuse.
const LONG_TERM_LOG_MEMORY_ID: MemoryId = MemoryId::new(17);
// Pillar 25 (What Skippy Knows), 2026-07-20 — the "I know Sean/Commander"
// relational-continuity axis, deliberately separate from Pillar 19's
// Evolution Matrix (that's personality; this is facts). User's explicit
// call: visible and editable, never autonomous/opaque — see the rejected
// "Troll Protocol" design note in the originating memory file for the
// categories this deliberately does NOT do (no Leverage tags, no covert
// emotional-intensity harvesting). 18 is the next free slot; never
// renumber/reuse.
const KNOWN_FACTS_MEMORY_ID: MemoryId = MemoryId::new(18);

// Pillar 19 (Self-Evolution & Metacognitive Matrix) — hard caps on every
// personality weight, confirmed 2026-06-22: growth should be natural and
// conversational, never a runaway drift that silences the persona entirely
// (e.g. snark_level hitting 0) or breaks character consistency at the other
// extreme. No "factory reset" exists by design — out-of-bounds correction
// happens via the Course Correction feedback loop, not a revert button.
const EVOLUTION_WEIGHT_MIN: f32 = 0.2;
const EVOLUTION_WEIGHT_MAX: f32 = 0.95;

// Rolling cap on a Principal's stored conversation: applied at write time so
// both stable memory usage and the context forwarded to OpenRouter stay
// bounded, instead of growing without limit over a long-lived conversation.
const MAX_HISTORY_MESSAGES: usize = 40;

// Generous bound since this holds up to MAX_HISTORY_MESSAGES whole messages
// per Principal, not one row like DocumentSection.

// Pillar 22 (Generated Artifacts) — max size of ONE chunk, enforced in
// append_artifact_chunk. The real constraint is the IC's own hard cap on a
// single ingress call/response payload (~2MB, see CLAUDE.md's
// list_sections_by_manual note for the same limit elsewhere) — a chunk
// accepted past this could never actually be sent as one call's argument or
// read back as one call's response. Comfortably below 2MB to leave room for
// Candid encoding overhead on top of the raw bytes.
const MAX_ARTIFACT_CHUNK_SIZE: usize = 1_800_000;

// Pillar 22 follow-up (2026-07-13) — sanity ceiling on a whole artifact's
// TOTAL size across all its chunks combined, not the IC's own call-size
// limit (chunking already handles that). This guards against a runaway
// upload (bug or otherwise) consuming unbounded stable memory. 50MB is
// generous for the real use case (large reference documents, full-length
// karaoke songs) without being unlimited.
const MAX_ARTIFACT_TOTAL_SIZE: u64 = 50_000_000;

// Session tokens are short-lived and only ever re-derived by logging in again,
// so they live in heap memory rather than stable memory — losing them on a
// canister upgrade just costs a re-login, not data.
const SESSION_TTL_NANOS: u64 = 30 * 60 * 1_000_000_000;

// Master Fuel Pump thresholds (Pillar 21).
// PUMP_THRESHOLD: if frontend drops below this, top it up.
// PUMP_AMOUNT: how many cycles to transfer per pump event.
// MIN_BACKEND_RESERVE: never pump if doing so would leave the backend below this.
const PUMP_THRESHOLD: u128 = 2_000_000_000_000;     // 2T cycles
const PUMP_AMOUNT: u128 = 2_000_000_000_000;         // 2T cycles — fills to threshold in one pump
const MIN_BACKEND_RESERVE: u128 = 3_000_000_000_000; // 3T cycles

/// A single indexed section/clause from a reference manual. `manual_name` (e.g.
/// "MMUCC_V6", "ANSI_D16") identifies which manual it belongs to, so new manuals
/// can be added without changing the storage schema or canister interface.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct DocumentSection {
    pub id: u64,
    pub manual_name: String,
    /// Manual-specific locator, e.g. a MMUCC data element number or ANSI D.16 clause.
    pub section: String,
    pub title: String,
    pub content: String,
    /// RAG embedding vector (Pillar 6), pre-normalized to unit length at insert
    /// time so similarity search is a plain dot product. `None` for entries
    /// that aren't part of the semantic search corpus (e.g. notes saved via
    /// the plain `add_manual_section`/`#saveNote` path).
    pub embedding: Option<Vec<f32>>,
    /// Document-level type/category (e.g. "code", "manual", "reference"),
    /// chosen at upload time and applied identically to every chunk of one
    /// document — same redundant-per-row pattern as `manual_name`. `Option`
    /// from day one (see the `Workspace.scratchpad` decode bug this same
    /// session for why a bare `String` field would break old records).
    /// `None`/empty for uncategorized manuals and for plain notes.
    pub category: Option<String>,
}

impl Storable for DocumentSection {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    // Unbounded on purpose: a Bounded max_size is RESERVED for every slot, so rare
    // big records made small ones cost the maximum (2.4 GB held for 56 MB of data).
    const BOUND: Bound = Bound::Unbounded;
}

/// One chunk of an uploaded document, embedding already computed by the proxy
/// (Pillar 6) — input to the bulk `add_manual_chunks`, so a multi-chunk
/// document upload is one `#[update]` call/consensus round instead of N.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct NewChunk {
    pub section: String,
    pub title: String,
    pub content: String,
    pub embedding: Vec<f32>,
}

/// A `search_similar_chunks` result, paired with its cosine similarity score
/// so the caller (the frontend) can apply its own "is this actually a good
/// match" threshold rather than the canister silently deciding for it.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ScoredSection {
    pub score: f32,
    pub section: DocumentSection,
}

/// A single turn in a Principal's rolling conversation history with Skippy.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Message {
    pub role: String,
    pub content: String,
    pub timestamp: u64,
    /// Set by overwrite_turn_content once the Async Janitor's background
    /// compression pass replaces this turn's content with a dense shorthand
    /// summary. Must survive reload (unlike the frontend-only flag this
    /// replaced) so the frontend can keep routing this turn into a system
    /// note instead of the normal role sequence after get_history — without
    /// this marker, a compressed turn coming back from a fresh login/reload
    /// is indistinguishable from a real reply and gets fed to the LLM (and
    /// rendered on screen) as literal in-character dialogue.
    pub compressed: Option<bool>,
    /// Recall index, same meaning as LongTermLogEntry.embedding; moves there with the message.
    pub embedding: Option<Vec<f32>>,
}

#[derive(CandidType, Deserialize, Clone, Debug, Default)]
pub struct ConversationHistory {
    pub messages: Vec<Message>,
}

impl Storable for ConversationHistory {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    // Unbounded on purpose: a Bounded max_size is RESERVED for every slot, so rare
    // big records made small ones cost the maximum (2.4 GB held for 56 MB of data).
    const BOUND: Bound = Bound::Unbounded;
}

/// Pillar 24 (Long-Term Memory) — one message that aged out of a workspace's
/// 40-message rolling window, preserved instead of discarded. `content` is
/// whatever the message held at drain time: almost always the Async
/// Janitor's compressed one-liner (it runs per-turn, well ahead of a message
/// reaching the back of a 40-deep window), but occasionally the original raw
/// text if compression hadn't landed yet — either way nothing is lost.
/// `id` comes from the same global NEXT_ID counter as every other entity
/// here, so entries read back in insertion (chronological) order via a plain
/// BTreeMap scan, same pattern as EvolutionLogEntry.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct LongTermLogEntry {
    pub id: u64,
    pub owner: Principal,
    pub workspace_id: u64,
    pub role: String,
    pub content: String,
    pub timestamp: u64,
    /// Recall index, set on the user half of each exchange and covering both halves.
    /// None = not indexed yet; Some(empty) = looked at and not worth recalling.
    pub embedding: Option<Vec<f32>>,
}

/// One archived exchange (what was said, what Skippy answered) for recall.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RecalledExchange {
    pub id: u64,
    pub user_text: String,
    pub reply: String,
    pub timestamp: u64,
    pub score: f32,
}

impl Storable for LongTermLogEntry {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    // Unbounded on purpose: a Bounded max_size is RESERVED for every slot, so rare
    // big records made small ones cost the maximum (2.4 GB held for 56 MB of data).
    const BOUND: Bound = Bound::Unbounded;
}

/// Composite key for `HISTORY` (Pillar 10) — each Principal can now have many
/// workspaces, each with its own rolling conversation, instead of one flat
/// stream per Principal. `Ord`/`PartialOrd` are derived field-order
/// (principal first) purely so this can key a `StableBTreeMap`; no query
/// relies on that ordering.
#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct HistoryKey {
    pub principal: Principal,
    pub workspace_id: u64,
}

impl Storable for HistoryKey {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 64,
        is_fixed_size: false,
    };
}

/// `Active` workspaces show up in the main switcher; `Archived` ones are
/// hidden from it but stay fully intact in stable memory until either
/// restored or explicitly hard-deleted (Pillar 10 — archiving never implies
/// deletion).
#[derive(CandidType, Deserialize, Clone, Debug, PartialEq)]
pub enum WorkspaceStatus {
    Active,
    Archived,
}

/// A user-defined project/context partition for conversation history
/// (Pillar 10). Private per-Principal — never shared between the two
/// whitelisted users, unlike the manual/RAG library (Pillar 6).
///
/// `scratchpad` (Pillar 10 extension, Phase 5.6.1): free text pinned to this
/// workspace and prepended to every `/respond` call for it, so critical
/// metadata (case numbers, constraints) doesn't slide out of the rolling
/// history window. `associated_manuals` is purely a visual/organizational
/// pin (a checklist of manual names) — it never changes what RAG actually
/// retrieves (Pillar 6's "global, not siloed" rule still holds; every
/// workspace can pull from every manual regardless of this list).
///
/// Both are `Option` rather than bare `String`/`Vec<String>` — confirmed
/// live 2026-06-21: Candid's decode only defaults a *missing* field to its
/// type's default when that field is `Option<T>` (decodes to `None`); a
/// plain `String`/`Vec<T>` field absent from already-stored bytes (any
/// `Workspace` record created before this change) fails to decode with a
/// hard subtyping-error trap. `None` means "empty," same as before.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Workspace {
    pub id: u64,
    pub owner: Principal,
    pub name: String,
    pub status: WorkspaceStatus,
    pub created_at: u64,
    pub scratchpad: Option<String>,
    pub associated_manuals: Option<Vec<String>>,
    // Set once the Critic Loop (Pillar 19) has either run OR been explicitly
    // skipped (opt-out) for this workspace's closing history — checked by
    // BOTH archive_workspace and delete_workspace before firing it again, so
    // a workspace that gets archived then later restored-and-deleted can't
    // double-apply personality deltas for the same conversation (2026-07-19).
    pub critic_loop_resolved: Option<bool>,
}

impl Storable for Workspace {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        // Bumped from 2_000 — a scratchpad can hold a real paragraph of notes
        // plus a list of manual names; 10kB is comfortably generous for both
        // while still nowhere near the document-section bound.
        max_size: 10_000,
        is_fixed_size: false,
    };
}

/// Pillar 7 (Courier Queue) — a pending cross-profile message, queued by one
/// whitelisted Principal for the other. No `recipient` field needed: with
/// exactly two whitelisted Principals (Pillar 2), "the other one" is always
/// unambiguous given the sender, resolved server-side in
/// `queue_courier_message` — the frontend never needs to know the other
/// Principal's value at all.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct CourierMessage {
    pub id: u64,
    pub recipient: Principal,
    pub sender: Principal,
    pub content: String,
    pub created_at: u64,
}

impl Storable for CourierMessage {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 2_000,
        is_fixed_size: false,
    };
}

/// Pillar 12 (Guardian Emergency Protocol) — one triggered panic event. The
/// `secure_token` is what the SMS link to whitelist contacts carries; the
/// proxy resolves it to find the right in-memory live-audio buffer, never
/// the canister directly (contacts viewing the live feed never call the
/// canister at all — only the device owner's own authenticated session ever
/// writes here, via `append_emergency_audio_chunk`).
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct EmergencyEvent {
    pub id: u64,
    pub owner: Principal,
    pub secure_token: String,
    pub started_at: u64,
    // Added 2026-07-27 — user's explicit call: real emergencies stay
    // permanently undeletable (the original evidence-protection design is
    // unchanged), but test/practice triggers need a way to be marked and
    // cleaned up. None/Some(false) both mean "not a test" — only
    // Some(true) unlocks delete_emergency below.
    pub is_test: Option<bool>,
}

impl Storable for EmergencyEvent {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 500,
        is_fixed_size: false,
    };
}

/// Pillar 12 — one finalized chunk of the permanent evidentiary audio
/// ledger. Append-only by design: unlike Pillar 4's everyday audio notes,
/// this is potential evidence of a crime against the user, so no delete
/// method is ever offered for this store (confirmed in the pillar spec).
/// `data` is whatever the proxy hands the frontend to forward on — today
/// that's the raw finalized chunk bytes; real encryption-at-rest (mentioned
/// in the live spec) is a known gap, not yet implemented — see CLAUDE.md.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct EmergencyAudioChunk {
    pub id: u64,
    pub emergency_id: u64,
    pub data: Vec<u8>,
    pub created_at: u64,
}

impl Storable for EmergencyAudioChunk {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    // Unbounded on purpose: a Bounded max_size is RESERVED for every slot, so rare
    // big records made small ones cost the maximum (2.4 GB held for 56 MB of data).
    const BOUND: Bound = Bound::Unbounded;
}

/// Pillar 22 (Generated Artifacts) — anything Skippy creates (karaoke songs,
/// workspace exports, Project Briefs) that the user explicitly saves beyond
/// the one-off browser download those features already offer. Unlike Pillar
/// 12's emergency audio ledger, this is NOT append-only — no evidentiary
/// requirement here, so `delete_artifact` is a real, offered method.
///
/// `data` is kept (not removed) purely for backward compatibility with any
/// artifact saved before 2026-07-13's chunked-storage follow-up — decoding
/// an old stored record still needs a value for every non-Option field.
/// Every artifact saved from 2026-07-13 onward leaves `data` empty and uses
/// `total_size`/`chunk_count` (both `Option` per the Candid schema
/// invariant — old records predate these fields entirely) plus the real
/// bytes in `ARTIFACT_CHUNKS` instead, since a single blob field can never
/// hold anything past the IC's ~2MB call size limit.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct GeneratedArtifact {
    pub id: u64,
    pub owner: Principal,
    pub kind: String,
    pub data: Vec<u8>,
    pub mime: Option<String>,
    pub title: Option<String>,
    pub created_at: u64,
    pub total_size: Option<u64>,
    pub chunk_count: Option<u32>,
    // User-entered free-text note (2026-07-14) — lets the user tell similar
    // saves apart later without downloading each one. Option-wrapped per the
    // Candid schema invariant: records saved before this field existed have
    // no value for it.
    pub notes: Option<String>,
}

impl Storable for GeneratedArtifact {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    // Unbounded: artifacts saved before chunking still hold their whole blob inline.
    const BOUND: Bound = Bound::Unbounded;
}

/// Metadata-only view of a GeneratedArtifact, returned by `list_my_artifacts`
/// so listing doesn't pull every blob's full bytes over the wire — only
/// `get_artifact_chunk` (fetching one chunk at a time) returns real bytes.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ArtifactMeta {
    pub id: u64,
    pub kind: String,
    pub mime: Option<String>,
    pub title: Option<String>,
    pub created_at: u64,
    pub total_size: Option<u64>,
    pub chunk_count: Option<u32>,
    pub notes: Option<String>,
}

/// Composite key for `ARTIFACT_CHUNKS` (Pillar 22 follow-up) — mirrors
/// `HistoryKey`'s pattern. `Ord`/`PartialOrd` are derived field-order
/// (artifact_id first) purely so this can key a `StableBTreeMap`; no query
/// relies on that ordering, but it does mean all of one artifact's chunks
/// sort contiguously, which is a nice property even though nothing depends
/// on it today.
#[derive(CandidType, Deserialize, Clone, Debug, PartialEq, Eq, PartialOrd, Ord)]
pub struct ArtifactChunkKey {
    pub artifact_id: u64,
    pub chunk_index: u32,
}

impl Storable for ArtifactChunkKey {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 32,
        is_fixed_size: false,
    };
}

/// One chunk of a large artifact's bytes — MAX_ARTIFACT_CHUNK_SIZE-bounded
/// by construction (append_artifact_chunk rejects anything larger), so this
/// can always be sent/returned as a single IC call's payload.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct ArtifactChunk {
    pub data: Vec<u8>,
}

impl Storable for ArtifactChunk {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    // Unbounded on purpose: a Bounded max_size is RESERVED for every slot, so rare
    // big records made small ones cost the maximum (2.4 GB held for 56 MB of data).
    const BOUND: Bound = Bound::Unbounded;
}

/// Pillar 23 (Contacts) — a durable per-owner address book so a voice
/// command like "email the plumber" can resolve to a real address without
/// ever dictating one (email addresses are only ever entered via a typed
/// form, never spoken). `relationship`/`company`/`keywords` are all
/// searched together when resolving a spoken name/description to a contact
/// — the frontend owns that matching logic, this struct just holds the data.
/// `shared` defaults false (private) at creation; the user's explicit call
/// 2026-07-14 was "private and both... default to private" — a contact only
/// becomes visible to the other whitelisted Principal when its owner opts
/// in, and only the owner can ever change that (see assert_contact_owner).
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct Contact {
    pub id: u64,
    pub owner: Principal,
    pub name: String,
    pub email: String,
    pub relationship: Option<String>,
    pub company: Option<String>,
    pub keywords: Option<Vec<String>>,
    pub shared: bool,
    pub created_at: u64,
}

impl Storable for Contact {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 2_000,
        is_fixed_size: false,
    };
}

/// Pillar 16 (Tactical Roster) — "who Skippy is currently addressing," a
/// persona/tone signal only, same non-security caveat as speaker recognition
/// and everything else under this pillar. No `shared` field, unlike Contact
/// — this was never designed for cross-Principal visibility, so
/// `list_my_roster_profiles` returns the caller's own entries only.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct RosterProfile {
    pub id: u64,
    pub owner: Principal,
    pub name: String,
    pub trigger_phrase: String,
    pub role: Option<String>,
    pub notes: Option<String>,
    pub created_at: u64,
}

impl Storable for RosterProfile {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 2_000,
        is_fixed_size: false,
    };
}

/// Pillar 25 (What Skippy Knows) — one durable, user-visible fact about the
/// owner, either extracted by the proxy's tight-whitelist fact-extraction
/// pass (pets, family/relationships, ongoing projects, stated likes/
/// dislikes, recurring life events — nothing resembling Pillar 19's
/// Evolution Matrix, which is personality, not facts) or entered directly by
/// the user. Owner-only, no sharing — same reasoning as RosterProfile, this
/// was never designed for cross-Principal visibility.
///
/// `follow_up_at` is optional: most facts are just standing context (always
/// injected into /respond); a fact with a value here is instead surfaced as
/// a one-time gentle nudge once that time has passed, then should be cleared
/// by the caller (set back to `None` via update_known_fact) so it doesn't
/// nudge on every single turn forever.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct KnownFact {
    pub id: u64,
    pub owner: Principal,
    pub fact: String,
    pub category: Option<String>,
    pub follow_up_at: Option<u64>,
    pub created_at: u64,
}

impl Storable for KnownFact {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 2_000,
        is_fixed_size: false,
    };
}

/// A Principal's self-set display name and ElevenLabs voice ID (Pillar 3's
/// dual-voice routing). Not secret, unlike the whitelist — settable at
/// runtime by each user for themselves, no redeploy needed.
#[derive(CandidType, Deserialize, Clone, Debug, Default)]
pub struct PersonaProfile {
    pub name: Option<String>,
    pub voice_id: Option<String>,
}

impl Storable for PersonaProfile {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 2_000,
        is_fixed_size: false,
    };
}

/// Pillar 19 (Self-Evolution & Metacognitive Matrix) — a per-Principal set of
/// personality weights Skippy calibrates over time: the archive-time Critic
/// Loop (proxy-driven self-critique over a closed workspace) and the
/// immediate Course Correction feedback loop (a direct in-chat reprimand)
/// both adjust these via `record_evolution_event`, which hard-clamps every
/// field to [EVOLUTION_WEIGHT_MIN, EVOLUTION_WEIGHT_MAX]. Defaults match the
/// baseline default-mode persona — a brand-new caller hasn't evolved away
/// from anything yet.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct EvolutionProfile {
    pub snark_level: f32,
    pub vendor_skepticism: f32,
    pub technical_precision: f32,
    pub proactive_interruption: f32,
}

impl Default for EvolutionProfile {
    fn default() -> Self {
        EvolutionProfile {
            snark_level: 0.7,
            vendor_skepticism: 0.6,
            technical_precision: 0.7,
            proactive_interruption: 0.5,
        }
    }
}

impl Storable for EvolutionProfile {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 200,
        is_fixed_size: false,
    };
}

/// Argument type for `record_evolution_event` — signed deltas applied to the
/// caller's current weights, not absolute values, so a partial adjustment
/// (e.g. only snark_level) doesn't require resending the other three.
#[derive(CandidType, Deserialize, Clone, Debug, Default)]
pub struct EvolutionDeltas {
    pub snark_level_delta: f32,
    pub vendor_skepticism_delta: f32,
    pub technical_precision_delta: f32,
    pub proactive_interruption_delta: f32,
}

/// An append-only explanation of why a weight changed — surfaced to the user
/// as a plain-language evolution history, distinct from the raw weights
/// themselves. No delete method, by design, same "the record speaks for
/// itself" reasoning as Pillar 12's emergency audio ledger, just much lower
/// stakes here — this is meant to be read back, not edited.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct EvolutionLogEntry {
    pub id: u64,
    pub owner: Principal,
    pub timestamp: u64,
    pub summary: String,
}

impl Storable for EvolutionLogEntry {
    fn to_bytes(&self) -> Cow<'_, [u8]> {
        Cow::Owned(Encode!(self).unwrap())
    }

    fn into_bytes(self) -> Vec<u8> {
        Encode!(&self).unwrap()
    }

    fn from_bytes(bytes: Cow<[u8]>) -> Self {
        Decode!(bytes.as_ref(), Self).unwrap()
    }

    const BOUND: Bound = Bound::Bounded {
        max_size: 2_000,
        is_fixed_size: false,
    };
}

/// Returned by `validate_session` so the proxy gets everything it needs
/// (caller identity, display name, voice) from the one query it already
/// makes on every request, instead of a second round trip.
#[derive(CandidType, Deserialize, Clone, Debug)]
pub struct SessionInfo {
    pub principal: Principal,
    pub name: Option<String>,
    pub voice_id: Option<String>,
}

thread_local! {
    static MEMORY_MANAGER: RefCell<MemoryManager<DefaultMemoryImpl>> =
        // 1 MiB buckets, not the 8 MiB default: each of the 19 stores holds at least one.
        // Only applies to fresh memory; existing memory keeps the size it was made with.
        RefCell::new(MemoryManager::init_with_bucket_size(DefaultMemoryImpl::default(), BUCKET_PAGES));

    static MANUAL_SECTIONS: RefCell<StableBTreeMap<u64, DocumentSection, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(MANUAL_SECTIONS_MEMORY_ID)),
        ));

    static NEXT_ID: RefCell<StableCell<u64, Memory>> =
        RefCell::new(StableCell::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(NEXT_ID_MEMORY_ID)),
            0,
        ));

    // Set once via #[init] and persisted in stable memory, so the whitelist
    // survives canister upgrades without needing the deploy-time args again.
    static COMMANDER_PRINCIPAL: RefCell<StableCell<Principal, Memory>> =
        RefCell::new(StableCell::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(COMMANDER_PRINCIPAL_MEMORY_ID)),
            Principal::anonymous(),
        ));

    static PARTNER_PRINCIPAL: RefCell<StableCell<Principal, Memory>> =
        RefCell::new(StableCell::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(PARTNER_PRINCIPAL_MEMORY_ID)),
            Principal::anonymous(),
        ));

    // token -> (principal, expiry in nanoseconds since epoch)
    static SESSIONS: RefCell<HashMap<String, (Principal, u64)>> =
        RefCell::new(HashMap::new());

    static HISTORY: RefCell<StableBTreeMap<HistoryKey, ConversationHistory, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(HISTORY_MEMORY_ID)),
        ));

    static WORKSPACES: RefCell<StableBTreeMap<u64, Workspace, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(WORKSPACES_MEMORY_ID)),
        ));

    static COURIER_QUEUE: RefCell<StableBTreeMap<u64, CourierMessage, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(COURIER_QUEUE_MEMORY_ID)),
        ));

    static EMERGENCY_EVENTS: RefCell<StableBTreeMap<u64, EmergencyEvent, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(EMERGENCY_EVENTS_MEMORY_ID)),
        ));

    static EMERGENCY_AUDIO: RefCell<StableBTreeMap<u64, EmergencyAudioChunk, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(EMERGENCY_AUDIO_MEMORY_ID)),
        ));

    static PERSONA_PROFILES: RefCell<StableBTreeMap<Principal, PersonaProfile, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(PERSONA_PROFILES_MEMORY_ID)),
        ));

    static EVOLUTION_PROFILES: RefCell<StableBTreeMap<Principal, EvolutionProfile, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(EVOLUTION_PROFILES_MEMORY_ID)),
        ));

    static EVOLUTION_LOG: RefCell<StableBTreeMap<u64, EvolutionLogEntry, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(EVOLUTION_LOG_MEMORY_ID)),
        ));

    // Master Fuel Pump (Pillar 21) — the frontend canister ID to monitor.
    // Stored in stable memory so it survives upgrades.
    // Default: anonymous principal = "not yet configured" (pump will no-op).
    static FRONTEND_CANISTER_ID: RefCell<StableCell<Principal, Memory>> =
        RefCell::new(StableCell::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(FRONTEND_CANISTER_ID_MEMORY_ID)),
            Principal::anonymous(),
        ));

    static GENERATED_ARTIFACTS: RefCell<StableBTreeMap<u64, GeneratedArtifact, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(GENERATED_ARTIFACTS_MEMORY_ID)),
        ));

    static ARTIFACT_CHUNKS: RefCell<StableBTreeMap<ArtifactChunkKey, ArtifactChunk, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(ARTIFACT_CHUNKS_MEMORY_ID)),
        ));

    static CONTACTS: RefCell<StableBTreeMap<u64, Contact, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(CONTACTS_MEMORY_ID)),
        ));

    static ROSTER_PROFILES: RefCell<StableBTreeMap<u64, RosterProfile, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(ROSTER_PROFILES_MEMORY_ID)),
        ));

    static LONG_TERM_LOG: RefCell<StableBTreeMap<u64, LongTermLogEntry, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(LONG_TERM_LOG_MEMORY_ID)),
        ));

    static KNOWN_FACTS: RefCell<StableBTreeMap<u64, KnownFact, Memory>> =
        RefCell::new(StableBTreeMap::init(
            MEMORY_MANAGER.with(|m| m.borrow().get(KNOWN_FACTS_MEMORY_ID)),
        ));

    // TOCTOU guard: the canister suspends at every .await, allowing a concurrent
    // message (timer fire + manual trigger_fuel_pump) to re-enter pump_frontend_cycles
    // simultaneously. This flag serialises pump invocations; the second caller exits
    // immediately rather than racing through the reserve check.
    static PUMP_IN_PROGRESS: Cell<bool> = Cell::new(false);
}

#[init]
fn init(commander: Principal, partner: Principal, frontend: Principal) {
    COMMANDER_PRINCIPAL.with(|c| c.borrow_mut().set(commander));
    PARTNER_PRINCIPAL.with(|c| c.borrow_mut().set(partner));
    FRONTEND_CANISTER_ID.with(|c| c.borrow_mut().set(frontend));
    setup_pump_timer();
}

// ic-cdk only invokes #[init] on a fresh install, never on `dfx deploy`
// upgrades of an already-installed canister — without this, every later
// deploy would silently keep whichever whitelist was set at first install,
// ignoring the --argument passed on subsequent deploys. Re-applying the same
// args here keeps `npm run deploy:local` idempotent either way.
// Timers do NOT survive upgrades — setup_pump_timer() must be called here too.
#[post_upgrade]
fn post_upgrade(commander: Principal, partner: Principal, frontend: Principal) {
    init(commander, partner, frontend);
}

/// Traps if the caller isn't one of the two whitelisted Principals; otherwise
/// returns the caller so call sites that need it (e.g. `login`) don't have to
/// call `msg_caller()` again.
fn assert_whitelisted() -> Principal {
    let caller = ic_cdk::api::msg_caller();
    let commander = COMMANDER_PRINCIPAL.with(|c| *c.borrow().get());
    let partner = PARTNER_PRINCIPAL.with(|c| *c.borrow().get());
    if caller != commander && caller != partner {
        ic_cdk::trap("Caller is not an authorized Principal.");
    }
    caller
}

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{:02x}", b)).collect()
}

// candid::Nat wraps a BigUint. Convert to u128 via decimal string — safe
// across all candid/num-bigint version combinations and doesn't require
// num-traits in scope. Performance is irrelevant for a daily timer.
fn nat_to_u128(n: candid::Nat) -> u128 {
    n.to_string().replace('_', "").parse::<u128>().unwrap_or(u128::MAX)
}

/// Master Fuel Pump (Pillar 21) — runs daily to top up the frontend asset
/// canister. Requires the backend to be a controller of the frontend so that
/// `canister_status` can read the frontend's cycle balance.
async fn pump_frontend_cycles() {
    // Serialise concurrent invocations (timer fire + manual trigger_fuel_pump can both
    // be in-flight simultaneously because the canister suspends at .await).
    let already_running = PUMP_IN_PROGRESS.with(|f| {
        if f.get() { true } else { f.set(true); false }
    });
    if already_running {
        ic_cdk::println!("[MasterFuelPump] pump already in flight — skipping concurrent invocation");
        return;
    }

    use ic_cdk::management_canister::{CanisterIdRecord, canister_status, deposit_cycles};

    let frontend_id = FRONTEND_CANISTER_ID.with(|c| *c.borrow().get());
    if frontend_id == Principal::anonymous() {
        // Not yet configured (first deploy before frontend ID was set). Skip silently.
        PUMP_IN_PROGRESS.with(|f| f.set(false));
        return;
    }

    // Read the frontend's current cycle balance.
    // ic-cdk 0.19: canister_status takes &CanisterIdRecord and returns CanisterStatusResult directly.
    let frontend_cycles = match canister_status(&CanisterIdRecord { canister_id: frontend_id }).await {
        Ok(status) => nat_to_u128(status.cycles),
        Err(e) => {
            ic_cdk::println!("[MasterFuelPump] canister_status error: {:?}", e);
            PUMP_IN_PROGRESS.with(|f| f.set(false));
            return;
        }
    };

    if frontend_cycles >= PUMP_THRESHOLD {
        PUMP_IN_PROGRESS.with(|f| f.set(false));
        return; // frontend is healthy — nothing to do
    }

    // Ensure the backend keeps enough reserve to stay alive after the transfer.
    let backend_cycles = ic_cdk::api::canister_cycle_balance();
    if (backend_cycles as u128) < PUMP_AMOUNT + MIN_BACKEND_RESERVE {
        ic_cdk::println!(
            "[MasterFuelPump] insufficient reserve (have {}T, need {}T + {}T reserve) — skipping",
            backend_cycles / 1_000_000_000_000,
            PUMP_AMOUNT / 1_000_000_000_000,
            MIN_BACKEND_RESERVE / 1_000_000_000_000,
        );
        PUMP_IN_PROGRESS.with(|f| f.set(false));
        return;
    }

    // ic-cdk 0.19: deposit_cycles takes &CanisterIdRecord and attaches the given cycles to the call.
    match deposit_cycles(&CanisterIdRecord { canister_id: frontend_id }, PUMP_AMOUNT).await {
        Ok(()) => ic_cdk::println!(
            "[MasterFuelPump] pumped {}T cycles to frontend (was {}T, threshold {}T)",
            PUMP_AMOUNT / 1_000_000_000_000,
            frontend_cycles / 1_000_000_000_000,
            PUMP_THRESHOLD / 1_000_000_000_000,
        ),
        Err(e) => ic_cdk::println!("[MasterFuelPump] deposit_cycles error: {:?}", e),
    }
    PUMP_IN_PROGRESS.with(|f| f.set(false));
}

/// Registers the daily pump timer. Called at #[init] and #[post_upgrade]
/// because ic_cdk_timers timers do not survive canister upgrades.
/// ic-cdk-timers 1.0.0: set_timer_interval requires the closure to return a Future.
fn setup_pump_timer() {
    use std::time::Duration;
    ic_cdk_timers::set_timer_interval(Duration::from_secs(86_400), || async {
        pump_frontend_cycles().await;
    });
}

/// Manually trigger one pump cycle immediately. Whitelisted only — useful
/// for testing before waiting 24 hours for the first scheduled run.
#[update]
async fn trigger_fuel_pump() -> String {
    assert_whitelisted();
    pump_frontend_cycles().await;
    "Fuel pump cycle complete.".to_string()
}

/// Return the current pump configuration so the Fuel Gauge can display it.
#[query]
fn get_pump_config() -> (Principal, u128, u128, u128) {
    assert_whitelisted();
    let frontend_id = FRONTEND_CANISTER_ID.with(|c| *c.borrow().get());
    (frontend_id, PUMP_THRESHOLD, PUMP_AMOUNT, MIN_BACKEND_RESERVE)
}

fn take_next_id() -> u64 {
    NEXT_ID.with(|counter| {
        let id = *counter.borrow().get();
        counter.borrow_mut().set(id + 1);
        id
    })
}

#[update]
fn add_manual_section(manual_name: String, section: String, title: String, content: String) -> u64 {
    assert_whitelisted();
    let id = take_next_id();
    let doc = DocumentSection { id, manual_name, section, title, content, embedding: None, category: None };
    MANUAL_SECTIONS.with(|s| s.borrow_mut().insert(id, doc));
    id
}

/// Bulk insert for the Neo Skin upload pipeline (Pillar 6) — one call for an
/// entire document's worth of chunks instead of N sequential
/// `add_manual_section`-style calls, each of which would be its own
/// consensus round trip.
#[update]
fn add_manual_chunks(manual_name: String, category: Option<String>, chunks: Vec<NewChunk>) -> Vec<u64> {
    assert_whitelisted();
    MANUAL_SECTIONS.with(|s| {
        let mut s = s.borrow_mut();
        chunks
            .into_iter()
            .map(|chunk| {
                let id = take_next_id();
                let doc = DocumentSection {
                    id,
                    manual_name: manual_name.clone(),
                    section: chunk.section,
                    title: chunk.title,
                    content: chunk.content,
                    embedding: Some(normalize(chunk.embedding)),
                    category: category.clone(),
                };
                s.insert(id, doc);
                id
            })
            .collect()
    })
}

fn normalize(v: Vec<f32>) -> Vec<f32> {
    let norm = v.iter().map(|x| x * x).sum::<f32>().sqrt();
    if norm == 0.0 {
        v
    } else {
        v.into_iter().map(|x| x / norm).collect()
    }
}

/// Brute-force cosine similarity over every embedded chunk in the global
/// library (Pillar 6's "global, not siloed" RAG design — no manual_name
/// filter). Embeddings are stored pre-normalized (see `normalize` above), so
/// similarity here is a plain dot product. A `#[query]`, not an `#[update]` —
/// read-only, no consensus needed, and a brute-force scan over a
/// personal-reference-manual-scale corpus is trivially within a query call's
/// instruction budget; no ANN/HNSW indexing needed at this scale.
#[query]
fn search_similar_chunks(query_embedding: Vec<f32>, top_k: u32) -> Vec<ScoredSection> {
    assert_whitelisted();
    let query = normalize(query_embedding);
    let mut scored: Vec<ScoredSection> = MANUAL_SECTIONS.with(|s| {
        s.borrow()
            .iter()
            .filter_map(|entry| {
                let section = entry.value().clone();
                let embedding = section.embedding.as_ref()?;
                if embedding.len() != query.len() {
                    return None; // mismatched dimension (different embedding model/config) — skip rather than panic
                }
                let score = embedding.iter().zip(query.iter()).map(|(a, b)| a * b).sum::<f32>();
                Some(ScoredSection { score, section })
            })
            .collect()
    });
    scored.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    scored.truncate(top_k as usize);
    scored
}

/// Literal substring search, complementary to `search_similar_chunks` —
/// pure embedding similarity is bad at "does any document literally mention
/// X" exact recall (a vague question doesn't share vocabulary with the
/// source text), so the frontend also sends word stems from the query here.
/// This runs server-side specifically so it scales with real document sizes
/// (a single 500-page manual can be 1000+ chunks, and the corpus is global
/// across every uploaded manual, not just one) — it's a cheap O(n) string
/// scan with no embedding math, so it stays fast regardless of corpus size,
/// and only the (typically small) set of actual hits crosses the wire,
/// instead of the frontend fetching a huge slice just to scan it itself.
#[query]
fn search_manuals_by_keyword(stems: Vec<String>) -> Vec<DocumentSection> {
    assert_whitelisted();
    let needles: Vec<String> = stems
        .into_iter()
        .map(|s| s.to_lowercase())
        .filter(|s| !s.is_empty())
        .collect();
    if needles.is_empty() {
        return Vec::new();
    }
    MANUAL_SECTIONS.with(|s| {
        s.borrow()
            .iter()
            .filter(|entry| {
                let section = entry.value();
                let haystack = format!(
                    "{} {} {}",
                    section.manual_name.to_lowercase(),
                    section.title.to_lowercase(),
                    section.content.to_lowercase()
                );
                // ALL extracted stems must co-occur, not just any single one —
                // confirmed live 2026-06-21: with OR matching, a single common
                // word incidentally present in a large real manual (e.g. a city
                // name turning up in an address/jurisdiction example) made every
                // question mentioning it register as a false "hit," which wrongly
                // suppressed Steel Rain's web search and the Dumbass Loop's
                // permission-ask (both think local data already answered it).
                // Requiring every stem to appear together still finds genuine
                // exact-term lookups (e.g. "Flintlock Protocol" -> both stems
                // co-occur in the one real section about it) while making an
                // incidental single-word collision across a 500+ page corpus
                // astronomically less likely.
                needles.iter().all(|n| haystack.contains(n.as_str()))
            })
            .map(|entry| entry.value().clone())
            .take(50) // cap the worst case (a very common stem) — TOP_K trims further on the frontend
            .collect()
    })
}

/// Bulk delete-by-manual for the Knowledge Manager (Pillar 6's RAG manual
/// hygiene patch) — one atomic call instead of the frontend collecting ids
/// via `list_sections_by_manual` and calling `delete_manual_section` per id.
#[update]
fn delete_manual(manual_name: String) -> u64 {
    assert_whitelisted();
    MANUAL_SECTIONS.with(|s| {
        let mut s = s.borrow_mut();
        let ids: Vec<u64> = s
            .iter()
            .filter(|entry| entry.value().manual_name == manual_name)
            .map(|entry| *entry.key())
            .collect();
        for id in &ids {
            s.remove(id);
        }
        ids.len() as u64
    })
}

#[query]
fn get_manual_section(id: u64) -> Option<DocumentSection> {
    assert_whitelisted();
    MANUAL_SECTIONS.with(|s| s.borrow().get(&id))
}

// Generic by design, same as the rest of this store: notes are just sections
// under the reserved "SKIPPY_NOTES" manual name, so this one method covers
// both per-note deletion (Notes Vault) and the Knowledge Manager's "delete
// by manual" (collect ids via list_sections_by_manual, then call this per id).
#[update]
fn delete_manual_section(id: u64) -> bool {
    assert_whitelisted();
    MANUAL_SECTIONS.with(|s| s.borrow_mut().remove(&id)).is_some()
}

/// Distinct manual names that actually have at least one stored section —
/// used by the frontend to populate manual pickers/checklists with real
/// content instead of a hardcoded guess-list (confirmed live 2026-06-21: the
/// old frontend constant included `MMUCC_V6`/`ANSI_D16` as always-present
/// options even though nothing had ever been uploaded under those names,
/// which is misleading in the Pillar 10 "pinned manuals" checklist
/// specifically — checking a manual there implies it's real reference
/// material for the project).
#[query]
fn list_manual_names() -> Vec<String> {
    assert_whitelisted();
    let mut names: Vec<String> = MANUAL_SECTIONS.with(|s| {
        s.borrow()
            .iter()
            .map(|entry| entry.value().manual_name.clone())
            .collect::<std::collections::BTreeSet<_>>()
            .into_iter()
            .collect()
    });
    names.sort();
    names
}

/// (manual_name, category) pairs for every manual that has a non-empty
/// category set — lets the frontend filter the pinned-manuals checklist by
/// type before sub-filtering by name. One category per manual_name (the
/// first non-empty one found among its chunks; in practice every chunk of
/// one upload shares the same category, set once at upload time).
#[query]
fn manual_category_map() -> Vec<(String, String)> {
    assert_whitelisted();
    let mut map = std::collections::BTreeMap::new();
    MANUAL_SECTIONS.with(|s| {
        for entry in s.borrow().iter() {
            let doc = entry.value();
            if let Some(category) = &doc.category {
                if !category.is_empty() {
                    map.entry(doc.manual_name.clone()).or_insert_with(|| category.clone());
                }
            }
        }
    });
    map.into_iter().collect()
}

// Defensive cap, not yet a live problem at current manual sizes — but this
// query has no limit at all today, and a large enough manual (or the
// continuously-growing Notes pseudo-manual) could eventually push a single
// response past ICP's ~2MB query response ceiling, breaking the "view this
// manual" screen outright. Does NOT affect uploads, storage, or RAG search
// (search_similar_chunks/search_manuals_by_keyword are untouched and still
// scan every section) — this only limits what one browse/view call returns.
const MAX_SECTIONS_PER_MANUAL_QUERY: usize = 200;

#[query]
fn list_sections_by_manual(manual_name: String) -> Vec<DocumentSection> {
    assert_whitelisted();
    let mut sections: Vec<DocumentSection> = MANUAL_SECTIONS.with(|s| {
        s.borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|doc| doc.manual_name == manual_name)
            .collect()
    });
    // MANUAL_SECTIONS.iter() walks the StableBTreeMap in ascending key (id)
    // order, i.e. the order sections were originally added — keep the most
    // recently added ones (drop from the front) rather than an arbitrary
    // truncation, so a continuously-growing Notes list still shows your
    // latest entries instead of getting stuck showing only the oldest ones.
    if sections.len() > MAX_SECTIONS_PER_MANUAL_QUERY {
        let skip = sections.len() - MAX_SECTIONS_PER_MANUAL_QUERY;
        sections.drain(0..skip);
    }
    sections
}

/// Called by the frontend right after an Internet Identity sign-in. Mints a
/// short-lived opaque token bound to the caller's Principal, which the
/// frontend then forwards to the proxy (see `validate_session`) so the proxy
/// — which calls this canister as itself, not as the end user — can prove
/// the request came from an authenticated, whitelisted session without ever
/// handling the user's II delegation directly.
#[update]
async fn login() -> Result<String, String> {
    let caller = assert_whitelisted();

    let random_bytes = ic_cdk::management_canister::raw_rand()
        .await
        .map_err(|e| format!("Failed to generate session token: {:?}", e))?;
    let token = to_hex(&random_bytes);

    let now = ic_cdk::api::time();
    let expiry = now + SESSION_TTL_NANOS;
    SESSIONS.with(|s| {
        let mut sessions = s.borrow_mut();
        sessions.retain(|_, (_, exp)| now < *exp);
        sessions.insert(token.clone(), (caller, expiry));
    });

    Ok(token)
}

#[query]
fn validate_session(token: String) -> Option<SessionInfo> {
    let now = ic_cdk::api::time();
    let principal = SESSIONS.with(|s| {
        s.borrow().get(&token).and_then(|(principal, expiry)| {
            if now < *expiry {
                Some(*principal)
            } else {
                None
            }
        })
    })?;
    let profile = PERSONA_PROFILES.with(|p| p.borrow().get(&principal));
    Some(SessionInfo {
        principal,
        name: profile.as_ref().and_then(|p| p.name.clone()),
        voice_id: profile.as_ref().and_then(|p| p.voice_id.clone()),
    })
}

/// Looks up a workspace by id and traps unless the caller owns it — same
/// "trust nothing, verify ownership" shape as `assert_whitelisted`, since
/// workspace ids are caller-suppliable (returned by `create_workspace`, but
/// nothing stops a client from passing back an arbitrary u64).
fn assert_workspace_owner(caller: Principal, workspace_id: u64) -> Workspace {
    let workspace = WORKSPACES.with(|w| w.borrow().get(&workspace_id));
    match workspace {
        Some(w) if w.owner == caller => w,
        _ => ic_cdk::trap("Workspace not found or not owned by caller."),
    }
}

/// Creates a new Active workspace owned by the caller (Pillar 10). Workspaces
/// reuse the same global auto-increment counter as manual sections — there's
/// no need for a separate id space.
#[update]
fn create_workspace(name: String) -> u64 {
    let caller = assert_whitelisted();
    let id = take_next_id();
    let workspace = Workspace {
        id,
        owner: caller,
        name,
        status: WorkspaceStatus::Active,
        created_at: ic_cdk::api::time(),
        scratchpad: None,
        associated_manuals: None,
        critic_loop_resolved: None,
    };
    WORKSPACES.with(|w| w.borrow_mut().insert(id, workspace));
    id
}

/// Pillar 10 extension (Phase 5.6.1) — overwrites the workspace's pinned
/// scratchpad text. A plain set, not an append, matching the sidebar text
/// box's own save semantics (the whole field is edited and re-saved).
#[update]
fn update_scratchpad(workspace_id: u64, scratchpad: String) {
    let caller = assert_whitelisted();
    let mut workspace = assert_workspace_owner(caller, workspace_id);
    workspace.scratchpad = Some(scratchpad);
    WORKSPACES.with(|w| w.borrow_mut().insert(workspace_id, workspace));
}

/// Pillar 10 extension (Phase 5.6.1) — overwrites the full list of manual
/// names visually pinned to this workspace. Purely organizational: does not
/// affect what RAG actually retrieves (Pillar 6's "global, not siloed" rule).
#[update]
fn update_associated_manuals(workspace_id: u64, manuals: Vec<String>) {
    let caller = assert_whitelisted();
    let mut workspace = assert_workspace_owner(caller, workspace_id);
    workspace.associated_manuals = Some(manuals);
    WORKSPACES.with(|w| w.borrow_mut().insert(workspace_id, workspace));
}

#[query]
fn list_my_workspaces() -> Vec<Workspace> {
    let caller = assert_whitelisted();
    WORKSPACES.with(|w| {
        w.borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|ws| ws.owner == caller)
            .collect()
    })
}

#[update]
fn archive_workspace(workspace_id: u64) {
    let caller = assert_whitelisted();
    let mut workspace = assert_workspace_owner(caller, workspace_id);
    workspace.status = WorkspaceStatus::Archived;
    WORKSPACES.with(|w| w.borrow_mut().insert(workspace_id, workspace));
}

// Called by the frontend right before archive_workspace/delete_workspace
// fires (or skips) the Critic Loop for a workspace's closing history — see
// Workspace.critic_loop_resolved's comment for why this exists. Idempotent:
// calling it twice is harmless, it just re-sets the same flag.
#[update]
fn mark_critic_loop_resolved(workspace_id: u64) {
    let caller = assert_whitelisted();
    let mut workspace = assert_workspace_owner(caller, workspace_id);
    workspace.critic_loop_resolved = Some(true);
    WORKSPACES.with(|w| w.borrow_mut().insert(workspace_id, workspace));
}

#[update]
fn restore_workspace(workspace_id: u64) {
    let caller = assert_whitelisted();
    let mut workspace = assert_workspace_owner(caller, workspace_id);
    workspace.status = WorkspaceStatus::Active;
    WORKSPACES.with(|w| w.borrow_mut().insert(workspace_id, workspace));
}

/// Hard-delete (Pillar 10) — removes the workspace record and its
/// conversation history. Intended to be called only after the frontend has
/// offered the user an export; nothing server-side enforces that ordering.
#[update]
fn delete_workspace(workspace_id: u64) {
    let caller = assert_whitelisted();
    assert_workspace_owner(caller, workspace_id);
    WORKSPACES.with(|w| w.borrow_mut().remove(&workspace_id));
    HISTORY.with(|h| {
        h.borrow_mut().remove(&HistoryKey { principal: caller, workspace_id });
    });
    // Deleted means gone: this used to leave everything past the 40-message window behind.
    forget_log_entries(|e| e.owner == caller && e.workspace_id == workspace_id);
}

fn forget_log_entries(matches: impl Fn(&LongTermLogEntry) -> bool) -> u32 {
    LONG_TERM_LOG.with(|log| {
        let mut log = log.borrow_mut();
        let ids: Vec<u64> = log.iter().filter(|e| matches(&e.value())).map(|e| *e.key()).collect();
        for id in &ids {
            log.remove(id);
        }
        ids.len() as u32
    })
}

/// Clears the caller's own messages left over from workspaces they deleted before
/// delete_workspace cleaned up after itself. Finds nothing once that has been done.
#[update]
fn forget_deleted_workspaces() -> u32 {
    let caller = assert_whitelisted();
    forget_log_entries(|e| {
        e.owner == caller && WORKSPACES.with(|w| !w.borrow().contains_key(&e.workspace_id))
    })
}

/// Appends one user/assistant turn to the caller's rolling conversation
/// history for one workspace (Pillar 10) in a single round trip, trimming
/// from the front if it exceeds MAX_HISTORY_MESSAGES. The proxy never calls
/// this directly — it has no way to act as a specific end user (see Pillar
/// 1's implementation note in CLAUDE.md) — the frontend calls it with its
/// own authenticated identity right after a Skippy reply comes back.
/// Returns the timestamp this turn was recorded under, so the caller can
/// later address this exact assistant message (e.g. the Async Janitor's
/// background compression pass) without racing "the last message" if
/// another turn lands before compression finishes. See overwrite_turn_content.
///
/// Pillar 24 (2026-07-20): messages trimmed off the front for exceeding
/// MAX_HISTORY_MESSAGES are archived to LONG_TERM_LOG instead of discarded —
/// see archive_to_long_term_log and LongTermLogEntry's doc comment.
#[update]
fn append_turn(workspace_id: u64, user_text: String, assistant_text: String) -> u64 {
    let caller = assert_whitelisted();
    assert_workspace_owner(caller, workspace_id);
    let key = HistoryKey { principal: caller, workspace_id };
    let now = ic_cdk::api::time();
    HISTORY.with(|h| {
        let mut h = h.borrow_mut();
        let mut history = h.get(&key).unwrap_or_default();
        history.messages.push(Message { role: "user".to_string(), content: user_text, timestamp: now, compressed: None, embedding: None });
        history.messages.push(Message { role: "assistant".to_string(), content: assistant_text, timestamp: now, compressed: None, embedding: None });
        if history.messages.len() > MAX_HISTORY_MESSAGES {
            let excess = history.messages.len() - MAX_HISTORY_MESSAGES;
            let drained: Vec<Message> = history.messages.drain(0..excess).collect();
            archive_to_long_term_log(caller, workspace_id, drained);
        }
        h.insert(key, history);
    });
    now
}

/// Pillar 24 — moves messages aging out of the rolling window into the
/// unbounded long-term log rather than losing them. Called only from
/// append_turn, right before the drained messages would otherwise be gone
/// for good.
fn archive_to_long_term_log(owner: Principal, workspace_id: u64, messages: Vec<Message>) {
    LONG_TERM_LOG.with(|log| {
        let mut log = log.borrow_mut();
        for msg in messages {
            let id = take_next_id();
            log.insert(
                id,
                LongTermLogEntry {
                    id,
                    owner,
                    workspace_id,
                    role: msg.role,
                    content: msg.content,
                    timestamp: msg.timestamp,
                    embedding: msg.embedding,
                },
            );
        }
    });
}

/// Pillar 24 — read back one workspace's long-term log, oldest first (the
/// BTreeMap's natural key order, since `id` comes from the monotonic global
/// counter). Owner-checked same as get_history — which also means this
/// traps once the workspace record itself is gone (assert_workspace_owner
/// needs a live Workspace to check against), so callers must read it BEFORE
/// delete_workspace removes the record, not after. #resolveCriticLoop
/// already does this correctly (resolves before delete); a future "browse
/// what a deleted workspace's long-term log held" feature would need a
/// different lookup path that doesn't depend on the Workspace record still
/// existing.
#[query]
fn get_long_term_log(workspace_id: u64) -> Vec<LongTermLogEntry> {
    let caller = assert_whitelisted();
    assert_workspace_owner(caller, workspace_id);
    LONG_TERM_LOG.with(|log| {
        log.borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|entry| entry.owner == caller && entry.workspace_id == workspace_id)
            // The index is large and no reader wants it; leaving it in would hit the reply size cap.
            .map(|entry| LongTermLogEntry { embedding: None, ..entry })
            .collect()
    })
}

/// How many archived messages recall looks back over, newest first. Keeps the scan well inside
/// the query instruction limit however long the log grows.
const RECALL_SCAN_LIMIT: usize = 6_000;

/// Walks the caller's archived exchanges newest first. append_turn always stores a user message
/// and its reply together, so a pair is two neighbours with one timestamp. Only exchanges whose
/// workspace still exists are visited: deleting a workspace must make Skippy forget it.
fn for_each_exchange(caller: Principal, mut visit: impl FnMut(&LongTermLogEntry, &LongTermLogEntry) -> bool) {
    let live: Vec<u64> = WORKSPACES.with(|w| {
        w.borrow().iter().filter(|e| e.value().owner == caller).map(|e| *e.key()).collect()
    });
    // Conversations still in their 40-message window first. They have no counter id, so their
    // timestamp stands in for one (see HISTORY_ID_FLOOR).
    for workspace_id in live.iter().rev() {
        let key = HistoryKey { principal: caller, workspace_id: *workspace_id };
        let Some(history) = HISTORY.with(|h| h.borrow().get(&key)) else { continue };
        let entry = |m: &Message| LongTermLogEntry {
            id: m.timestamp,
            owner: caller,
            workspace_id: *workspace_id,
            role: m.role.clone(),
            content: m.content.clone(),
            timestamp: m.timestamp,
            embedding: m.embedding.clone(),
        };
        for pair in history.messages.rchunks_exact(2) {
            if pair[0].role == "user"
                && pair[1].role == "assistant"
                && pair[0].timestamp == pair[1].timestamp
                && !visit(&entry(&pair[0]), &entry(&pair[1]))
            {
                return;
            }
        }
    }
    LONG_TERM_LOG.with(|log| {
        let log = log.borrow();
        let mut reply: Option<LongTermLogEntry> = None;
        for entry in log.iter().rev().take(RECALL_SCAN_LIMIT) {
            let entry = entry.value();
            if entry.owner != caller || !live.contains(&entry.workspace_id) {
                continue;
            }
            if entry.role == "assistant" {
                reply = Some(entry);
            } else if let Some(r) = reply.take() {
                if r.timestamp == entry.timestamp
                    && r.workspace_id == entry.workspace_id
                    && !visit(&entry, &r)
                {
                    return;
                }
            }
        }
    })
}

/// Ids at or above this are nanosecond timestamps of messages still in HISTORY; real ids come
/// from the NEXT_ID counter and stay far below it.
const HISTORY_ID_FLOOR: u64 = 1 << 60;

fn to_memory(user: &LongTermLogEntry, reply: &LongTermLogEntry, score: f32) -> RecalledExchange {
    RecalledExchange {
        id: user.id,
        user_text: user.content.clone(),
        reply: reply.content.clone(),
        timestamp: user.timestamp,
        score,
    }
}

/// Exchanges the frontend still has to embed (the canister cannot call the embedding model).
#[query]
fn list_unindexed_memories(limit: u32) -> Vec<RecalledExchange> {
    let caller = assert_whitelisted();
    let limit = limit.min(200) as usize;
    let mut out = Vec::new();
    if limit > 0 {
        for_each_exchange(caller, |user, reply| {
            if user.embedding.is_none() {
                out.push(to_memory(user, reply, 0.0));
            }
            out.len() < limit
        });
    }
    out
}

/// Stores recall vectors, normalized like manual sections so search is a plain dot product.
/// An empty vector marks an exchange as not worth recalling. Entries that are not the caller's
/// are skipped.
#[update]
fn index_memories(items: Vec<(u64, Vec<f32>)>) -> u32 {
    let caller = assert_whitelisted();
    let mut done = 0;
    let mut in_history: HashMap<u64, Vec<f32>> = HashMap::new();
    LONG_TERM_LOG.with(|log| {
        let mut log = log.borrow_mut();
        for (id, embedding) in items {
            let embedding = if embedding.is_empty() { embedding } else { normalize(embedding) };
            if id >= HISTORY_ID_FLOOR {
                in_history.insert(id, embedding);
                continue;
            }
            let Some(mut entry) = log.get(&id) else { continue };
            if entry.owner != caller {
                continue;
            }
            entry.embedding = Some(embedding);
            log.insert(id, entry);
            done += 1;
        }
    });
    if in_history.is_empty() {
        return done;
    }
    HISTORY.with(|h| {
        let mut h = h.borrow_mut();
        let mine: Vec<HistoryKey> =
            h.iter().filter(|e| e.key().principal == caller).map(|e| e.key().clone()).collect();
        for key in mine {
            let Some(mut history) = h.get(&key) else { continue };
            let mut changed = false;
            for m in history.messages.iter_mut().filter(|m| m.role == "user") {
                // get, not remove: two exchanges can share a timestamp, and one left unindexed
                // would be handed out again forever.
                if let Some(embedding) = in_history.get(&m.timestamp) {
                    m.embedding = Some(embedding.clone());
                    changed = true;
                    done += 1;
                }
            }
            if changed {
                h.insert(key, history);
            }
        }
    });
    done
}

/// Recall: the caller's own archived exchanges closest in meaning to the query.
#[query]
fn search_memories(
    query_embedding: Vec<f32>,
    top_k: u32,
    min_score: f32,
    current_workspace: Option<u64>,
) -> Vec<RecalledExchange> {
    let caller = assert_whitelisted();
    let query = normalize(query_embedding);
    let mut hits = Vec::new();
    for_each_exchange(caller, |user, reply| {
        // The open conversation's recent messages are already in front of him.
        if user.id >= HISTORY_ID_FLOOR && Some(user.workspace_id) == current_workspace {
            return true;
        }
        if let Some(e) = user.embedding.as_ref().filter(|e| !e.is_empty() && e.len() == query.len()) {
            let score = e.iter().zip(query.iter()).map(|(a, b)| a * b).sum::<f32>();
            if score >= min_score {
                hits.push(to_memory(user, reply, score));
            }
        }
        true
    });
    hits.sort_by(|a, b| b.score.partial_cmp(&a.score).unwrap_or(std::cmp::Ordering::Equal));
    hits.truncate(top_k.min(10) as usize);
    hits
}

/// Async Janitor support: swaps a previously-stored assistant message's
/// content for a compressed version once the background compression pass
/// finishes, addressed by the exact timestamp append_turn returned (not
/// "the last message" — a later turn may already have landed by the time
/// compression completes). Silently no-ops if the turn was already trimmed
/// off by MAX_HISTORY_MESSAGES or the timestamp doesn't match — this is a
/// best-effort background touch-up, not a source of truth write.
#[update]
fn overwrite_turn_content(workspace_id: u64, timestamp: u64, compressed_text: String) {
    let caller = assert_whitelisted();
    assert_workspace_owner(caller, workspace_id);
    let key = HistoryKey { principal: caller, workspace_id };
    HISTORY.with(|h| {
        let mut h = h.borrow_mut();
        if let Some(mut history) = h.get(&key) {
            if let Some(msg) = history
                .messages
                .iter_mut()
                .find(|m| m.role == "assistant" && m.timestamp == timestamp)
            {
                msg.content = compressed_text;
                msg.compressed = Some(true);
                h.insert(key, history);
            }
        }
    });
}

#[query]
fn get_history(workspace_id: u64) -> Vec<Message> {
    let caller = assert_whitelisted();
    assert_workspace_owner(caller, workspace_id);
    let key = HistoryKey { principal: caller, workspace_id };
    let mut messages = HISTORY.with(|h| h.borrow().get(&key).map(|history| history.messages).unwrap_or_default());
    for m in &mut messages {
        m.embedding = None; // large, and no reader of the conversation wants it
    }
    messages
}

#[update]
fn purge_history(workspace_id: u64) {
    let caller = assert_whitelisted();
    assert_workspace_owner(caller, workspace_id);
    let key = HistoryKey { principal: caller, workspace_id };
    HISTORY.with(|h| {
        h.borrow_mut().remove(&key);
    });
    forget_log_entries(|e| e.owner == caller && e.workspace_id == workspace_id);
}

/// Each user sets their own display name/voice — no `principal` argument,
/// caller is the key, same pattern as `append_turn`/`get_history`. Full
/// overwrite of both fields; no partial-update support needed for v1.
#[update]
fn set_persona_profile(name: String, voice_id: String) {
    let caller = assert_whitelisted();
    PERSONA_PROFILES.with(|p| {
        p.borrow_mut().insert(
            caller,
            PersonaProfile { name: Some(name), voice_id: Some(voice_id) },
        );
    });
}

#[query]
fn get_my_persona_profile() -> Option<PersonaProfile> {
    let caller = assert_whitelisted();
    PERSONA_PROFILES.with(|p| p.borrow().get(&caller))
}

/// Pillar 19 — the caller's current evolved weights, or baseline defaults if
/// they've never evolved away from them yet (no separate "has this user ever
/// evolved" flag needed; a fresh default is indistinguishable from, and
/// behaviorally identical to, a real unevolved profile).
#[query]
fn get_my_evolution_profile() -> EvolutionProfile {
    let caller = assert_whitelisted();
    EVOLUTION_PROFILES.with(|p| p.borrow().get(&caller).unwrap_or_default())
}

fn clamp_evolution_weight(value: f32) -> f32 {
    value.clamp(EVOLUTION_WEIGHT_MIN, EVOLUTION_WEIGHT_MAX)
}

/// Applies signed deltas to the caller's own weights and logs why — the one
/// place the [EVOLUTION_WEIGHT_MIN, EVOLUTION_WEIGHT_MAX] clamp is enforced,
/// so both the archive-time Critic Loop (proxy self-critique) and the
/// frontend's immediate Course Correction phrase detection funnel through
/// here rather than each re-implementing the clamp themselves.
#[update]
fn record_evolution_event(deltas: EvolutionDeltas, summary: String) -> u64 {
    let caller = assert_whitelisted();
    EVOLUTION_PROFILES.with(|p| {
        let mut p = p.borrow_mut();
        let mut profile = p.get(&caller).unwrap_or_default();
        profile.snark_level = clamp_evolution_weight(profile.snark_level + deltas.snark_level_delta);
        profile.vendor_skepticism =
            clamp_evolution_weight(profile.vendor_skepticism + deltas.vendor_skepticism_delta);
        profile.technical_precision =
            clamp_evolution_weight(profile.technical_precision + deltas.technical_precision_delta);
        profile.proactive_interruption =
            clamp_evolution_weight(profile.proactive_interruption + deltas.proactive_interruption_delta);
        p.insert(caller, profile);
    });
    let id = take_next_id();
    let entry = EvolutionLogEntry {
        id,
        owner: caller,
        timestamp: ic_cdk::api::time(),
        summary,
    };
    EVOLUTION_LOG.with(|l| l.borrow_mut().insert(id, entry));
    id
}

/// Most recent `limit` of the caller's own evolution log entries — same
/// "ascending-id store, tail of the Vec is the most recent" trick already
/// used by note retrieval, no timestamp parsing needed.
#[query]
fn list_my_evolution_log(limit: u32) -> Vec<EvolutionLogEntry> {
    let caller = assert_whitelisted();
    EVOLUTION_LOG.with(|l| {
        let mut entries: Vec<EvolutionLogEntry> = l
            .borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|e| e.owner == caller)
            .collect();
        let len = entries.len();
        if len > limit as usize {
            entries = entries.split_off(len - limit as usize);
        }
        entries
    })
}

/// Pillar 7 — queues a message for "the other" whitelisted Principal. With
/// exactly two whitelisted Principals, the recipient is always unambiguous
/// given the sender: whichever of commander/partner isn't the caller.
#[update]
fn queue_courier_message(content: String) -> u64 {
    let caller = assert_whitelisted();
    let commander = COMMANDER_PRINCIPAL.with(|c| *c.borrow().get());
    let partner = PARTNER_PRINCIPAL.with(|c| *c.borrow().get());
    let recipient = if caller == commander { partner } else { commander };
    let id = take_next_id();
    let message = CourierMessage {
        id,
        recipient,
        sender: caller,
        content,
        created_at: ic_cdk::api::time(),
    };
    COURIER_QUEUE.with(|q| q.borrow_mut().insert(id, message));
    id
}

/// Pillar 7 — delivers and clears every pending message addressed to the
/// caller in one atomic call, per spec ("delivered... then cleared"). An
/// `#[update]`, not `#[query]`, since it mutates the queue.
#[update]
fn pop_pending_courier_messages() -> Vec<CourierMessage> {
    let caller = assert_whitelisted();
    COURIER_QUEUE.with(|q| {
        let mut q = q.borrow_mut();
        let pending: Vec<CourierMessage> = q
            .iter()
            .filter(|entry| entry.value().recipient == caller)
            .map(|entry| entry.value().clone())
            .collect();
        for message in &pending {
            q.remove(&message.id);
        }
        pending
    })
}

/// Pillar 7 — which of these courier messages the caller sent are still waiting in the queue (not
/// yet collected by the other Principal's Skippy). Lets the sender's app notice a message that has
/// sat uncollected and fall back to a push to the recipient's phone (2026-10-08). Only the caller's
/// own messages are ever reported, and nothing about their content.
#[query]
fn courier_messages_pending(ids: Vec<u64>) -> Vec<u64> {
    let caller = assert_whitelisted();
    COURIER_QUEUE.with(|q| {
        let q = q.borrow();
        ids.into_iter()
            .take(50)
            .filter(|id| q.get(id).is_some_and(|m| m.sender == caller))
            .collect()
    })
}

fn assert_emergency_owner(caller: Principal, emergency_id: u64) -> EmergencyEvent {
    let event = EMERGENCY_EVENTS.with(|e| e.borrow().get(&emergency_id));
    match event {
        Some(e) if e.owner == caller => e,
        _ => ic_cdk::trap("Emergency event not found or not owned by caller."),
    }
}

/// Pillar 12 — records a triggered panic event for the permanent record.
/// `secure_token` is generated by the *proxy* (not here), since the proxy
/// needs it immediately to set up its own in-memory live-audio buffer
/// before the canister is ever involved — this call just persists the
/// association for the owner's own evidentiary ledger.
#[update]
fn start_emergency(secure_token: String) -> u64 {
    let caller = assert_whitelisted();
    let id = take_next_id();
    let event = EmergencyEvent {
        id,
        owner: caller,
        secure_token,
        started_at: ic_cdk::api::time(),
        is_test: None,
    };
    EMERGENCY_EVENTS.with(|e| e.borrow_mut().insert(id, event));
    id
}

/// Pillar 12 — appends one finalized audio chunk to the permanent,
/// append-only evidentiary ledger for a REAL emergency. Only
/// `delete_emergency` below can ever remove chunks, and only for an
/// emergency explicitly marked as a test — see its doc comment.
#[update]
fn append_emergency_audio_chunk(emergency_id: u64, data: Vec<u8>) -> u64 {
    let caller = assert_whitelisted();
    assert_emergency_owner(caller, emergency_id);
    let id = take_next_id();
    let chunk = EmergencyAudioChunk {
        id,
        emergency_id,
        data,
        created_at: ic_cdk::api::time(),
    };
    EMERGENCY_AUDIO.with(|a| a.borrow_mut().insert(id, chunk));
    id
}

/// Viewing is symmetric across both whitelisted principals — 2026-07-27,
/// matching how RAG is already deliberately global/not siloed (see
/// CLAUDE.md). An emergency SMS-notifies the OTHER principal, who is
/// already a direct participant in every event; there was never a real
/// privacy boundary between the two of you here, only an accidental one
/// from `list_my_emergencies` originally filtering by owner. No ownership
/// check beyond `assert_whitelisted` — any of the two legitimate household
/// members can view any household emergency's audio.
#[query]
fn list_emergency_audio_chunks(emergency_id: u64) -> Vec<EmergencyAudioChunk> {
    assert_whitelisted();
    if EMERGENCY_EVENTS.with(|e| e.borrow().get(&emergency_id)).is_none() {
        ic_cdk::trap("Emergency event not found.");
    }
    EMERGENCY_AUDIO.with(|a| {
        a.borrow()
            .iter()
            .filter(|entry| entry.value().emergency_id == emergency_id)
            .map(|entry| entry.value().clone())
            .collect()
    })
}

/// Renamed from list_my_emergencies 2026-07-27 — now genuinely returns
/// every household emergency, not just the caller's own, per the same
/// symmetric-visibility call as list_emergency_audio_chunks above.
#[query]
fn list_all_emergencies() -> Vec<EmergencyEvent> {
    assert_whitelisted();
    EMERGENCY_EVENTS.with(|e| e.borrow().iter().map(|entry| entry.value().clone()).collect())
}

/// 2026-07-27 — lets a test/practice trigger be flagged so it becomes
/// eligible for delete_emergency below. Owner-only (not symmetric like
/// viewing above) — deliberately more conservative for anything that can
/// lead to real deletion, even though only the triggering owner's own
/// events are affected either way in practice.
#[update]
fn mark_emergency_test(emergency_id: u64, is_test: bool) {
    let caller = assert_whitelisted();
    let mut event = assert_emergency_owner(caller, emergency_id);
    event.is_test = Some(is_test);
    EMERGENCY_EVENTS.with(|e| e.borrow_mut().insert(emergency_id, event));
}

/// 2026-07-27 — the one deliberate, narrow exception to Pillar 12's
/// original "no delete, ever" design. Real emergencies remain permanently
/// undeletable: this traps unless `is_test` was explicitly set true via
/// mark_emergency_test first, checked here server-side too (not just
/// hidden in the frontend) so the guarantee holds even if a future
/// frontend build has a bug. Removes the event AND every audio chunk
/// belonging to it.
#[update]
fn delete_emergency(emergency_id: u64) {
    let caller = assert_whitelisted();
    let event = assert_emergency_owner(caller, emergency_id);
    if event.is_test != Some(true) {
        ic_cdk::trap("Only emergencies explicitly marked as a test can be deleted.");
    }
    EMERGENCY_AUDIO.with(|a| {
        let mut store = a.borrow_mut();
        let ids: Vec<u64> = store
            .iter()
            .filter(|entry| entry.value().emergency_id == emergency_id)
            .map(|entry| *entry.key())
            .collect();
        for id in &ids {
            store.remove(id);
        }
    });
    EMERGENCY_EVENTS.with(|e| e.borrow_mut().remove(&emergency_id));
}

/// Pillar 8 (Fuel & Quotas Dashboard) — exposes the canister's own cycle
/// balance for the Fuel Gauge UI. Gated by the same two-Principal whitelist
/// rather than a separate admin concept — Pillar 8's spec flags that a real
/// admin/owner distinction is a future scoping question; with exactly two
/// users today, reusing assert_whitelisted() is the simplest correct choice.
#[query]
fn get_cycle_balance() -> u64 {
    assert_whitelisted();
    ic_cdk::api::canister_cycle_balance() as u64
}

/// Low-fuel alert feed: cycles left ABOVE the freezing reserve (0 = about to
/// freeze). Deliberately not whitelisted, like `validate_session`: the proxy
/// calls anonymously, and its alert must work when nobody is logged in.
/// Exposes one number and nothing about either user.
#[query]
fn get_spendable_cycles() -> u64 {
    u64::try_from(ic_cdk::api::canister_liquid_cycle_balance()).unwrap_or(u64::MAX)
}

/// Pillar 15 (Sovereign Guest Lockout) — the frontend's Guest Mode unlock
/// gate. Deliberately just assert_whitelisted() wrapped in a dedicated name
/// rather than a new auth mechanism: the real security boundary is the
/// frontend forcing a *fresh* WebAuthn ceremony before calling this with the
/// resulting identity (see #unlockGuestMode in App.js) — this check only
/// adds "and it must be one of the two whitelisted Principals," not "any
/// successfully authenticated identity" (e.g. a guest's own unrelated II
/// anchor).
#[query]
fn verify_unlock() -> bool {
    assert_whitelisted();
    true
}

#[query]
fn greet(name: String) -> String {
    format!("Hello, {}!", name)
}

/// Shared by every Pillar 22 method that operates on an existing artifact.
/// Traps (same "not found or not owned" non-leaking shape as
/// `assert_workspace_owner`) rather than returning a Result, matching this
/// file's established convention.
fn assert_artifact_owner(caller: Principal, id: u64) -> GeneratedArtifact {
    match GENERATED_ARTIFACTS.with(|a| a.borrow().get(&id)) {
        Some(art) if art.owner == caller => art,
        _ => ic_cdk::trap("Artifact not found or not owned by caller."),
    }
}

/// Pillar 22 (Generated Artifacts) — creates a new artifact record with zero
/// chunks so far; the caller then makes one or more `append_artifact_chunk`
/// calls to actually populate it (see that method's doc comment for why a
/// single blob-in-one-call design couldn't hold anything past ~1.8MB).
/// `kind` is a free-form tag the frontend defines and interprets (e.g.
/// "karaoke", "workspace_export", "project_brief") — the backend never
/// branches on it.
#[update]
fn start_artifact(kind: String, mime: Option<String>, title: Option<String>, notes: Option<String>) -> u64 {
    let caller = assert_whitelisted();
    let id = take_next_id();
    let artifact = GeneratedArtifact {
        id,
        owner: caller,
        kind,
        data: Vec::new(),
        mime,
        title,
        created_at: ic_cdk::api::time(),
        total_size: Some(0),
        chunk_count: Some(0),
        notes,
    };
    GENERATED_ARTIFACTS.with(|a| a.borrow_mut().insert(id, artifact));
    id
}

/// Appends one chunk (in order — the frontend is responsible for calling
/// this sequentially, chunk 0 first) to an artifact `start_artifact` already
/// created. Each chunk is capped at MAX_ARTIFACT_CHUNK_SIZE since it has to
/// travel as a single IC ingress call's argument; the running total across
/// all of an artifact's chunks is separately capped at
/// MAX_ARTIFACT_TOTAL_SIZE as a sanity backstop against unbounded stable
/// memory growth from a runaway upload.
#[update]
fn append_artifact_chunk(artifact_id: u64, chunk: Vec<u8>) {
    let caller = assert_whitelisted();
    let mut artifact = assert_artifact_owner(caller, artifact_id);
    if chunk.len() > MAX_ARTIFACT_CHUNK_SIZE {
        ic_cdk::trap("Chunk too large (over the IC's ~2MB call payload cap) — split it smaller.");
    }
    let chunk_index = artifact.chunk_count.unwrap_or(0);
    let new_total = artifact.total_size.unwrap_or(0) + chunk.len() as u64;
    if new_total > MAX_ARTIFACT_TOTAL_SIZE {
        ic_cdk::trap("Artifact too large overall (over the 50MB total size cap).");
    }
    ARTIFACT_CHUNKS.with(|c| {
        c.borrow_mut().insert(
            ArtifactChunkKey { artifact_id, chunk_index },
            ArtifactChunk { data: chunk },
        )
    });
    artifact.chunk_count = Some(chunk_index + 1);
    artifact.total_size = Some(new_total);
    GENERATED_ARTIFACTS.with(|a| a.borrow_mut().insert(artifact_id, artifact));
}

/// Fetches one chunk of one artifact, for the frontend to reassemble in
/// order (chunk 0, chunk 1, ...) up to the `chunk_count` reported by
/// `list_my_artifacts`/`get_artifact`. Always safe to return as a single
/// call's response since every stored chunk is MAX_ARTIFACT_CHUNK_SIZE-
/// bounded by `append_artifact_chunk`.
#[query]
fn get_artifact_chunk(artifact_id: u64, chunk_index: u32) -> Option<Vec<u8>> {
    let caller = assert_whitelisted();
    assert_artifact_owner(caller, artifact_id);
    ARTIFACT_CHUNKS
        .with(|c| c.borrow().get(&ArtifactChunkKey { artifact_id, chunk_index }))
        .map(|chunk| chunk.data)
}

/// Metadata-only listing (no blob data) of the caller's own saved artifacts
/// — keeps a routine list call cheap regardless of how large the underlying
/// artifacts are. Use `chunk_count` from here to drive a download loop over
/// `get_artifact_chunk`.
#[query]
fn list_my_artifacts() -> Vec<ArtifactMeta> {
    let caller = assert_whitelisted();
    GENERATED_ARTIFACTS.with(|a| {
        a.borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|art| art.owner == caller)
            .map(|art| ArtifactMeta {
                id: art.id,
                kind: art.kind,
                mime: art.mime,
                title: art.title,
                created_at: art.created_at,
                total_size: art.total_size,
                chunk_count: art.chunk_count,
                notes: art.notes,
            })
            .collect()
    })
}

/// Fetches one artifact's metadata (plus its legacy `data` field, only ever
/// populated for something saved before the 2026-07-13 chunked-storage
/// follow-up — everything since then leaves it empty and uses
/// `get_artifact_chunk` instead). Returns None for both "no such id" and
/// "exists but not yours" — same non-leaking shape as everywhere else
/// ownership is checked in this file.
#[query]
fn get_artifact(id: u64) -> Option<GeneratedArtifact> {
    let caller = assert_whitelisted();
    GENERATED_ARTIFACTS
        .with(|a| a.borrow().get(&id))
        .filter(|art| art.owner == caller)
}

/// Hard-delete — the whole point of this store versus a one-off download is
/// that the user can also make it go away again (unlike Pillar 12's
/// deliberately-append-only emergency audio). Also removes every chunk, not
/// just the metadata record.
#[update]
fn delete_artifact(id: u64) {
    let caller = assert_whitelisted();
    let artifact = assert_artifact_owner(caller, id);
    let chunk_count = artifact.chunk_count.unwrap_or(0);
    ARTIFACT_CHUNKS.with(|c| {
        let mut c = c.borrow_mut();
        for chunk_index in 0..chunk_count {
            c.remove(&ArtifactChunkKey { artifact_id: id, chunk_index });
        }
    });
    GENERATED_ARTIFACTS.with(|a| a.borrow_mut().remove(&id));
}

/// Shared by every Pillar 23 method that mutates an existing contact — only
/// the owner can edit/delete/re-share their own contact, even after it's
/// been shared with the other Principal (sharing only grants read/matching
/// visibility, never write access). Same non-leaking trap shape as
/// `assert_artifact_owner`.
fn assert_contact_owner(caller: Principal, id: u64) -> Contact {
    match CONTACTS.with(|c| c.borrow().get(&id)) {
        Some(contact) if contact.owner == caller => contact,
        _ => ic_cdk::trap("Contact not found or not owned by caller."),
    }
}

/// Pillar 23 (Contacts). `shared` defaults to whatever the caller passes —
/// the frontend's add-contact form defaults its checkbox to unchecked, so a
/// new contact is private unless the user explicitly opts in at creation
/// (or later, via update_contact).
#[update]
fn add_contact(
    name: String,
    email: String,
    relationship: Option<String>,
    company: Option<String>,
    keywords: Option<Vec<String>>,
    shared: bool,
) -> u64 {
    let caller = assert_whitelisted();
    let id = take_next_id();
    let contact = Contact {
        id,
        owner: caller,
        name,
        email,
        relationship,
        company,
        keywords,
        shared,
        created_at: ic_cdk::api::time(),
    };
    CONTACTS.with(|c| c.borrow_mut().insert(id, contact));
    id
}

/// Returns the caller's own contacts plus any of the other whitelisted
/// Principal's contacts they've marked `shared` — same "look up the other
/// Principal" idiom as `queue_courier_message`. A contact's owner never
/// changes when shared; the other Principal just gains read/matching
/// visibility, not write access (see assert_contact_owner).
#[query]
fn list_my_contacts() -> Vec<Contact> {
    let caller = assert_whitelisted();
    let commander = COMMANDER_PRINCIPAL.with(|c| *c.borrow().get());
    let partner = PARTNER_PRINCIPAL.with(|c| *c.borrow().get());
    let other = if caller == commander { partner } else { commander };
    CONTACTS.with(|c| {
        c.borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|contact| contact.owner == caller || (contact.owner == other && contact.shared))
            .collect()
    })
}

/// Full-replace update (matches this file's existing edit-form convention,
/// e.g. roster-style editing) — owner-only.
#[update]
fn update_contact(
    id: u64,
    name: String,
    email: String,
    relationship: Option<String>,
    company: Option<String>,
    keywords: Option<Vec<String>>,
    shared: bool,
) {
    let caller = assert_whitelisted();
    let mut contact = assert_contact_owner(caller, id);
    contact.name = name;
    contact.email = email;
    contact.relationship = relationship;
    contact.company = company;
    contact.keywords = keywords;
    contact.shared = shared;
    CONTACTS.with(|c| c.borrow_mut().insert(id, contact));
}

#[update]
fn delete_contact(id: u64) {
    let caller = assert_whitelisted();
    assert_contact_owner(caller, id);
    CONTACTS.with(|c| c.borrow_mut().remove(&id));
}

/// Same non-leaking trap shape as `assert_contact_owner` — no sharing here,
/// so ownership is a hard requirement, not a fallback check.
fn assert_roster_owner(caller: Principal, id: u64) -> RosterProfile {
    match ROSTER_PROFILES.with(|r| r.borrow().get(&id)) {
        Some(profile) if profile.owner == caller => profile,
        _ => ic_cdk::trap("Roster profile not found or not owned by caller."),
    }
}

#[update]
fn add_roster_profile(
    name: String,
    trigger_phrase: String,
    role: Option<String>,
    notes: Option<String>,
) -> u64 {
    let caller = assert_whitelisted();
    let id = take_next_id();
    let profile = RosterProfile {
        id,
        owner: caller,
        name,
        trigger_phrase,
        role,
        notes,
        created_at: ic_cdk::api::time(),
    };
    ROSTER_PROFILES.with(|r| r.borrow_mut().insert(id, profile));
    id
}

/// Owner-only, no sharing (unlike list_my_contacts) — Tactical Roster was
/// never designed with cross-Principal visibility in mind.
#[query]
fn list_my_roster_profiles() -> Vec<RosterProfile> {
    let caller = assert_whitelisted();
    ROSTER_PROFILES.with(|r| {
        r.borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|profile| profile.owner == caller)
            .collect()
    })
}

#[update]
fn update_roster_profile(
    id: u64,
    name: String,
    trigger_phrase: String,
    role: Option<String>,
    notes: Option<String>,
) {
    let caller = assert_whitelisted();
    let mut profile = assert_roster_owner(caller, id);
    profile.name = name;
    profile.trigger_phrase = trigger_phrase;
    profile.role = role;
    profile.notes = notes;
    ROSTER_PROFILES.with(|r| r.borrow_mut().insert(id, profile));
}

#[update]
fn delete_roster_profile(id: u64) {
    let caller = assert_whitelisted();
    assert_roster_owner(caller, id);
    ROSTER_PROFILES.with(|r| r.borrow_mut().remove(&id));
}

/// Same non-leaking trap shape as `assert_roster_owner` — owner-only, no
/// sharing.
fn assert_known_fact_owner(caller: Principal, id: u64) -> KnownFact {
    match KNOWN_FACTS.with(|f| f.borrow().get(&id)) {
        Some(fact) if fact.owner == caller => fact,
        _ => ic_cdk::trap("Known fact not found or not owned by caller."),
    }
}

/// Pillar 25 — called either by the proxy's fact-extraction pass (via the
/// frontend, which owns all canister writes — same "proxy can't act as a
/// specific end user" constraint as append_turn) or directly by the user
/// adding a fact themselves through the What Skippy Knows panel.
#[update]
fn add_known_fact(fact: String, category: Option<String>, follow_up_at: Option<u64>) -> u64 {
    let caller = assert_whitelisted();
    let id = take_next_id();
    let entry = KnownFact {
        id,
        owner: caller,
        fact,
        category,
        follow_up_at,
        created_at: ic_cdk::api::time(),
    };
    KNOWN_FACTS.with(|f| f.borrow_mut().insert(id, entry));
    id
}

/// Owner-only, no sharing — same as list_my_roster_profiles.
#[query]
fn list_my_known_facts() -> Vec<KnownFact> {
    let caller = assert_whitelisted();
    KNOWN_FACTS.with(|f| {
        f.borrow()
            .iter()
            .map(|entry| entry.value().clone())
            .filter(|fact| fact.owner == caller)
            .collect()
    })
}

#[update]
fn update_known_fact(id: u64, fact: String, category: Option<String>, follow_up_at: Option<u64>) {
    let caller = assert_whitelisted();
    let mut entry = assert_known_fact_owner(caller, id);
    entry.fact = fact;
    entry.category = category;
    entry.follow_up_at = follow_up_at;
    KNOWN_FACTS.with(|f| f.borrow_mut().insert(id, entry));
}

#[update]
fn delete_known_fact(id: u64) {
    let caller = assert_whitelisted();
    assert_known_fact_owner(caller, id);
    KNOWN_FACTS.with(|f| f.borrow_mut().remove(&id));
}

#[cfg(test)]
mod compact;
