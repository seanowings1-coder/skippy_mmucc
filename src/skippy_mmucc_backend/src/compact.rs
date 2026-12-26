//! Offline rebuild of a downloaded snapshot's stable memory into a compact one. Stable memory
//! never shrinks in place, so this is the only way to give space back.
//!   OLD=stable_memory.bin NEW=out.bin cargo test --release -p skippy_mmucc_backend \
//!     compact -- --ignored --nocapture
//! Emergency events and audio are dropped (test data, cleared by the Commander 2026-12-26).
use super::*;
use ic_stable_structures::{Memory as _, VectorMemory};
use std::fmt::Debug;

type Mgr = MemoryManager<VectorMemory>;

fn copy<K, V>(old: &Mgr, new: &Mgr, id: MemoryId, name: &str)
where
    K: Storable + Ord + Clone + Debug,
    V: Storable,
{
    let src = StableBTreeMap::<K, V, _>::init(old.get(id));
    let mut dst = StableBTreeMap::<K, V, _>::init(new.get(id));
    for e in src.iter() {
        dst.insert(e.key().clone(), e.value());
    }
    // Re-open from raw memory, as the canister will, and compare every record.
    drop(dst);
    let dst = StableBTreeMap::<K, V, _>::init(new.get(id));
    assert_eq!(src.len(), dst.len(), "{name}: count");
    for e in src.iter() {
        let got = dst.get(e.key()).unwrap_or_else(|| panic!("{name}: lost {:?}", e.key()));
        assert_eq!(e.value().to_bytes(), got.to_bytes(), "{name}: {:?} changed", e.key());
    }
    println!("{name}: {} records identical", dst.len());
}

fn copy_cell<T: Storable + Clone + PartialEq + Debug>(old: &Mgr, new: &Mgr, id: MemoryId, name: &str, default: T) {
    let src = StableCell::init(old.get(id), default.clone());
    StableCell::init(new.get(id), default.clone()).set(src.get().clone());
    let dst = StableCell::init(new.get(id), default);
    assert_eq!(src.get(), dst.get(), "{name}");
    println!("{name}: identical");
}

#[test]
#[ignore = "needs OLD and NEW paths"]
fn compact() {
    let bytes = std::fs::read(std::env::var("OLD").unwrap()).unwrap();
    let old_len = bytes.len();
    let old = Mgr::init(std::rc::Rc::new(RefCell::new(bytes)));
    let raw = VectorMemory::default();
    let new = Mgr::init_with_bucket_size(raw.clone(), BUCKET_PAGES);

    copy::<u64, DocumentSection>(&old, &new, MANUAL_SECTIONS_MEMORY_ID, "manual sections");
    copy_cell(&old, &new, NEXT_ID_MEMORY_ID, "next id", 0u64);
    copy_cell(&old, &new, COMMANDER_PRINCIPAL_MEMORY_ID, "commander", Principal::anonymous());
    copy_cell(&old, &new, PARTNER_PRINCIPAL_MEMORY_ID, "partner", Principal::anonymous());
    copy_cell(&old, &new, FRONTEND_CANISTER_ID_MEMORY_ID, "frontend id", Principal::anonymous());
    copy::<HistoryKey, ConversationHistory>(&old, &new, HISTORY_MEMORY_ID, "history");
    copy::<Principal, PersonaProfile>(&old, &new, PERSONA_PROFILES_MEMORY_ID, "persona profiles");
    copy::<u64, Workspace>(&old, &new, WORKSPACES_MEMORY_ID, "workspaces");
    copy::<u64, CourierMessage>(&old, &new, COURIER_QUEUE_MEMORY_ID, "courier queue");
    copy::<Principal, EvolutionProfile>(&old, &new, EVOLUTION_PROFILES_MEMORY_ID, "evolution profiles");
    copy::<u64, EvolutionLogEntry>(&old, &new, EVOLUTION_LOG_MEMORY_ID, "evolution log");
    copy::<u64, GeneratedArtifact>(&old, &new, GENERATED_ARTIFACTS_MEMORY_ID, "artifacts");
    copy::<ArtifactChunkKey, ArtifactChunk>(&old, &new, ARTIFACT_CHUNKS_MEMORY_ID, "artifact chunks");
    copy::<u64, Contact>(&old, &new, CONTACTS_MEMORY_ID, "contacts");
    copy::<u64, RosterProfile>(&old, &new, ROSTER_PROFILES_MEMORY_ID, "roster");
    copy::<u64, LongTermLogEntry>(&old, &new, LONG_TERM_LOG_MEMORY_ID, "long-term log");
    copy::<u64, KnownFact>(&old, &new, KNOWN_FACTS_MEMORY_ID, "known facts");

    drop(new);
    assert_eq!(raw.size() * 65_536, raw.borrow().len() as u64);
    std::fs::write(std::env::var("NEW").unwrap(), &*raw.borrow()).unwrap();
    println!("{:.1} MB -> {:.1} MB", old_len as f64 / 1e6, raw.borrow().len() as f64 / 1e6);
}
