import { html, render } from 'lit-html';
import { AuthClient } from '@dfinity/auth-client';
import { HttpAgent, Actor } from '@dfinity/agent';
import { Document, Packer, Paragraph, TextRun, HeadingLevel } from 'docx';
import { idlFactory } from 'declarations/skippy_mmucc_backend/skippy_mmucc_backend.did.js';
import { canisterId as BACKEND_CANISTER_ID } from 'declarations/skippy_mmucc_backend';
import { voiceIdAvailable, loadStoredVoiceprint, deleteVoiceprint, enrollVoice, startRecognition } from './voiceId.js';
import { RECALL_TOP_K, indexText, isRecallQuestion, isWorthRemembering, recallThreshold, stripTone } from './recall.js';

// Deliberately @dfinity/auth-client, not the newer @icp-sdk/auth: every
// self-hosted Internet Identity build (checked across releases from
// 2024-10-25 through 2026-06-15, by reading each tag's actual source) still
// implements only the legacy postMessage protocol for incoming sign-in
// requests (kind: "authorize-client", sessionPublicKey as a raw Uint8Array —
// see internet-identity's src/frontend/src/lib/legacy/flows/authorize/
// postMessageInterface.ts). @icp-sdk/auth only speaks the newer ICRC-25/34
// JSON-RPC protocol with no fallback, so it can never complete a handshake
// against a locally-deployed II canister, regardless of which release is
// pinned in dfx.json. @dfinity/auth-client speaks the legacy protocol
// natively. Everything else in this app keeps using @icp-sdk/core; only this
// login path uses the @dfinity/agent family, since the resulting Identity
// needs an agent built from the same family to authenticate calls.
//
// The popup II opens needs a fully-qualified URL reachable by the browser
// directly (it isn't routed through Vite's dev-server proxy). It must be the
// *subdomain* form (<canister-id>.<host>:4943), not the `?canisterId=` query
// form — the local replica's HTTP gateway only honors that query param on the
// single document request that carries it; the page's own relative asset
// requests have no canister hint at all and 400, leaving a blank popup. The
// subdomain form works because every relative request naturally inherits the
// same (canister-id-bearing) host. This only resolves for "localhost" (the
// `*.localhost` TLD always resolves to loopback, including through a
// Windows->WSL netsh portproxy) — a raw LAN IP can't be subdomained, so II
// login specifically won't work over phone/LAN bench testing without a
// wildcard-DNS-to-IP service (e.g. nip.io); the rest of the app's canister
// calls are unaffected since those go through Vite's same-origin "/api"
// proxy instead. No path/hash suffix is needed — the legacy protocol is
// triggered by the popup detecting window.opener, not by the URL.
// Tried and confirmed NOT viable (2026-06-21): tunneling the local replica
// (e.g. a free Cloudflare quick tunnel) to get a real HTTPS origin for
// mobile bench testing. Free `trycloudflare.com` quick tunnels only route a
// single fixed hostname per tunnel — no wildcard-subdomain support — so
// `<canister-id>.<tunnel-hostname>` never resolves (NXDOMAIN), and that's
// exactly the subdomain form this whole mechanism depends on. Fixing this
// for real needs either a paid Cloudflare account with a custom domain on a
// *named* tunnel (wildcard DNS), or — the actually-correct fix, not a
// workaround — just testing against production, where mainnet
// `identity.ic0.app` has no local-subdomain-routing problem at all. Decided
// 2026-06-21: defer full mobile/Guardian-Protocol hardware testing to
// production rather than keep fighting tunnel routing for a local dev test.
const IDENTITY_PROVIDER =
  process.env.DFX_NETWORK === 'ic'
    ? undefined // falls back to @dfinity/auth-client's mainnet default
    : `http://${process.env.CANISTER_ID_INTERNET_IDENTITY}.${window.location.hostname}:4943`;

// Mirrors the backend's MAX_HISTORY_MESSAGES cap so a long session without a
// page refresh doesn't keep growing the history payload sent to the proxy.
const MAX_LOCAL_HISTORY = 40;

// Pillar 25 (What Skippy Knows) — how many real turns pass between
// fact-extraction attempts (see #recordTurn/#extractFactsInBackground).
// Deliberately much coarser than the Async Janitor's every-turn compression:
// this is a deliberate look for new standing facts, not per-turn upkeep, and
// firing an extra LLM call every single turn would be needless cost for
// something that changes far less often than reply verbosity does.
const FACT_EXTRACTION_INTERVAL = 4;

// Safety net for history compressed by the Async Janitor *before* the
// `compressed` field existed on the backend Message struct (fixed
// 2026-07-11 — see overwrite_turn_content in lib.rs). Those old turns are
// permanently stuck with compressed unset even though their content is
// literally the Janitor's "[tone: X] fact; fact" shorthand — this pattern
// match catches them on every reload regardless of the flag, so they still
// get routed away from the live dialogue turn sequence instead of silently
// re-poisoning it. Purely additive/non-destructive: never touches stored
// data, just how a reload interprets it.
const LEGACY_COMPRESSED_SHORTHAND_PATTERN = /^\[tone:\s*[\w\s-]+\]/i;

// TEMPORARY DEBUG FLAG, 2026-07-27 — set true to see what's actually
// happening during a real Guardian Emergency test (state, live transcript,
// etc.) instead of a blank black screen. Only suppresses the OVERLAY's
// rendering — emergencyActive/ghostMode/commsOpen and everything they gate
// (TTS silencing, the emergency-phrase checks, the audio relay) are
// completely untouched, so this is safe to test with. MUST be flipped back
// to false before this is trusted for a real emergency again — a visible
// screen defeats Ghost Mode's whole purpose of not giving away that the
// phone is in use.
const DEBUG_SHOW_GHOST_MODE_UI = false;

const TRIGGER_PHRASES = [
  'let me make sure i write this down',
  'let me grab my notepad',
  'let me take a note',
  'let me write that down',
];

// Voice/text retrieval command (Pillar 4's "Note retrieval patch") — checked
// in #askSkippy itself (not #handleFinalChunk) so it works from both voice
// and typed input, same as mode/brain detection.
const NOTE_RETRIEVAL_PHRASES = [
  'read back my recent notes',
  'read back my notes',
  'read my recent notes',
  'read my notes back',
];
const RECENT_NOTES_COUNT = 5;

// Pillar 7 (Courier Queue) — leading-phrase trigger, fixed patterns rather
// than a second LLM classification call (same philosophy as every other
// trigger check in this file). No name/identity resolution needed here at
// all: with exactly two whitelisted Principals (Pillar 2), "the other one"
// is always unambiguous given the sender — resolved server-side in
// queue_courier_message, never client-side.
const COURIER_TRIGGER_PHRASES = [
  'tell my husband',
  'tell my wife',
  'tell my partner',
  'tell the commander',
  'let my husband know',
  'let my wife know',
  'let my partner know',
  'pass this along',
  'pass that along',
];

// Strips the matched leading trigger phrase (plus a connector word like
// "that"/"to say") off the *original-case* text, so the queued message
// content keeps its natural capitalization. Returns null if no trigger
// phrase was found.
function extractCourierContent(lowerText, originalText) {
  for (const phrase of COURIER_TRIGGER_PHRASES) {
    const idx = lowerText.indexOf(phrase);
    if (idx !== -1) {
      return originalText
        .slice(idx + phrase.length)
        .replace(/^[,:\s]*(that|to say|saying)?[,:\s]*/i, '')
        .trim();
    }
  }
  return null;
}

// Pillar 12 (Guardian Emergency Protocol) — voice overrides, only
// meaningful while an emergency is active (checked at the call site, not
// here, same as AFFIRMATION_PHRASES only mattering with a
// pending query). No phrase was specified in the original spec for ending
// the emergency entirely, so "stand down" was chosen to fit this app's
// existing Commander/tactical theme — flagged for the user to confirm or
// rename if they want something else.
// 'comes open'/'calms open'/'com open' added 2026-07-22 — confirmed live
// during a real Guardian test that the reversed-order variants of 'calms'/
// 'comes' were missing (only 'coms' had its reversed form), so a mis-heard
// "Skippy, open comms" fell through to a real web search mid-emergency.
const OPEN_COMMS_PHRASES = ['open comms', 'comms open', 'open calms', 'calms open', 'open coms', 'coms open', 'open com', 'com open', 'comes open', 'radio open', 'walkie-talkie', 'walkie talkie', 'walky talky'];
const GO_DARK_PHRASES = ['go dark'];
const STAND_DOWN_PHRASES = ['stand down', 'end emergency', 'end emergency dispatch'];

// Confirmed live 2026-07-22 (Tactical mode's Guardian test session): the mic
// occasionally catches nothing but a mangled fragment of the wake word
// itself ("skip", "skips") with zero real content attached, and — because
// Tactical mode deliberately fires an instant web search on any RAG miss —
// that noise was going all the way out as a genuine query and pulling
// arbitrary web content (including, once, a page with an embedded prompt
// injection) into the system prompt. This is intentionally narrow: it only
// swallows utterances that are ENTIRELY wake-word noise, not real short
// questions, so Tactical's actual instant-search behavior stays intact.
const WAKE_WORD_NOISE_ONLY = /^(hey |ok |okay )?skip(p?y)?'?s?\.?$/i;

// Pillar 15 (Sovereign Guest Lockout) — confirmed 2026-06-22: enabling is a
// single voice/text/button action with no confirmation step (the owner is
// deliberately about to hand off the device and wants zero friction, not a
// second "yes" to click); only the unlock side stays a deliberate manual
// process (a fresh WebAuthn re-authentication — see #unlockGuestMode).
const GUEST_MODE_TRIGGER_PHRASES = ['guest mode', 'enable guest mode'];

// Pillar 13 ("Civilian Briefing" Protocol) — one-shot, fixed phrase trigger.
// Sets publicDemo:true on the single /respond call containing the phrase;
// the proxy returns its canned monologue directly (no LLM call), and the
// next turn reverts to normal persona/mode with no lingering state here.
const CIVILIAN_BRIEFING_PHRASES = [
  'execute public briefing',
  'explain what you are to the group',
  'tell us what you are',
  'tell the group what you are',
  'give me your elevator pitch',
  'elevator pitch',
];

// Pillar 6 RAG retrieval tuning — see CLAUDE.md's Phase 5.6 entry for why
// these specific defaults (512-dim embeddings, brute-force cosine search at
// this app's scale). TOP_K caps what actually goes in the LLM prompt
// (context safety) for BOTH retrieval paths below: pure embedding
// similarity (search_similar_chunks) and literal keyword/stem matching
// (search_manuals_by_keyword) — the latter runs server-side specifically so
// it scales with real document sizes (a single 500-page manual can be
// 1000+ chunks, and the corpus is global across every uploaded manual);
// an earlier version tried to approximate this by asking
// search_similar_chunks for a huge top_k and scanning the result
// client-side, which silently stopped covering the whole corpus once any
// manual got large, and would have meant shipping huge embeddings-included
// payloads over the wire for no benefit.
const TOP_K = 4;
// Raised from 0.3 to 0.4, 2026-06-21: live testing against a real ~500-page
// manual showed every genuinely irrelevant chunk scoring 0.27-0.33 across
// several unrelated questions (a noise ceiling, not a fluke), while the one
// confirmed real hit scored 0.677 — a huge gap. At 0.3, a borderline-noise
// match (e.g. an address/object-damage form fragment scoring 0.309 against a
// weather question) was wrongly treated as a RAG hit, which suppressed both
// Steel Rain's web search and the Dumbass Loop's permission-ask, leaving the
// model free to fabricate an entire answer with no real grounding or
// instruction either way. 0.4 sits with margin above the observed noise
// ceiling and well below the one real hit.
const SIMILARITY_THRESHOLD = 0.4;

// Crude English stemming (strip a trailing -ing/-ed/-es/-s if what's left is
// still a real-looking word) — not real NLP, just enough so "remembering"/
// "remembered" both match a document about "remember". Generic words like
// "manual"/"document" are excluded so they stop acting as required magic
// words — the point of this pass is letting *topical* words drive recall.
const KEYWORD_STOPWORDS = new Set([
  'about', 'that', 'this', 'what', 'does', 'have', 'your', 'tell', 'give',
  'skippy', 'manual', 'manuals', 'document', 'documents', 'overview',
  'review', 'subject', 'commander',
]);

function extractKeywordStems(text) {
  const stems = text
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((w) => w.length > 3 && !KEYWORD_STOPWORDS.has(w))
    .map((w) => w.replace(/(ing|ed|es|s)$/, ''))
    .filter((w) => w.length > 3);
  return [...new Set(stems)];
}

// Direct override — skips RAG-miss detection and the Dumbass Loop's
// permission dance entirely, in any mode (already spec'd in CLAUDE.md
// Pillar 6, not new). "Steel rain"/tactical mode does this automatically on
// a miss already; this phrase forces it even on a RAG *hit*.
const WEB_OVERRIDE_PHRASES = [
  'go to the web',
  'go out to the web',
  'go out on the web',
  'go on the web',
  'search the web',
  'check the web',
  'look that up online',
  'look this up online',
];

// Fixed phrase pattern, not a second classification call — same philosophy
// as every other trigger-phrase check in this file. Only consulted when a
// pending offer is actually armed (pendingWebSearchQuery or
// pendingKaraokeOffer — see #askSkippy), so casual use of these words
// outside that context never accidentally triggers anything. Shared by both
// flows since "is this just a plain yes" is the same check either way.
// Includes a few natural multi-word phrasings ("yes let's do that") in
// addition to bare words — confirmed live 2026-06-24: isTrivialRemainder
// requires the ENTIRE remainder after stripping matched phrases to be just
// filler, so "yes let's do that" failed the check (leftover "let's do that"
// isn't filler) and silently fell through to a normal chat reply instead of
// firing the actual karaoke performance. Listing the full natural phrase
// here lets it get stripped too, same mechanism, no logic change needed.
const AFFIRMATION_PHRASES = [
  'yes',
  'yeah',
  'sure',
  'why not',
  'go ahead',
  'do it',
  'please do',
  'search',
  "let's do that",
  "let's do it",
  "lets do that",
  "lets do it",
  "let's go",
  'go for it',
  'go',
  'rock out',
  // Added 2026-10-08 (Sean: "yes Skippy go" wasn't landing): more of the natural ways to say yes
  // to an offer.
  'yep',
  'yup',
  'absolutely',
  'hit it',
  'sing it',
  'take it away',
  "let's hear it",
  'lets hear it',
];

// Pillar 23 phase 2 — send-confirmation cues for the email compose session,
// checked instead of (not alongside) AFFIRMATION_PHRASES + isTrivialRemainder.
// Live-tested 2026-07-15: real replies were "that's good can you send it" and
// a bare "send it" — neither is in AFFIRMATION_PHRASES, and even a phrase
// that does overlap ("go for it") would have failed the isTrivialRemainder
// gate anyway, since that gate exists for karaoke's "is a NEW topic being
// added on the confirm turn" ambiguity, which has no equivalent here — a
// send confirmation is never also carrying a revision worth preserving.
// Bare "send" is safe even inside "don't send ..." because isCancel (checked
// first, see below) already catches that exact phrase before this runs.
// "it's good" added after a second live test 2026-07-15 caught it missing —
// it fell to the revision branch instead and got treated as an edit
// instruction, same class of gap as the first round.
const EMAIL_SEND_CONFIRMATION_PHRASES = [
  'send it', 'send', 'go ahead and send', 'ship it', 'good to go', "that's good",
  "it's good", 'its good', "that's fine", "that's great", 'sounds good', 'looks good',
  'perfect', 'that works', 'go for it', 'yes', 'yeah', 'sure',
];

// Pillar 3's persona/Brain Switching trigger phrases — plain substring
// matching on the transcript, no secondary classification call. "behave"
// and "be yourself" require a "skippy" lead-in elsewhere in the same chunk
// since they're short/common words that could otherwise false-trigger
// (e.g. "I told the dog to behave"); "steel rain" and the thinking-hat
// phrase are distinctive enough to match as plain substrings.
const MODE_TRIGGER_PHRASES_WITH_LEAD_IN = {
  'be yourself': 'default',
  behave: 'professional',
};
// "still rain" is a confirmed real speech-to-text mishearing of "steel
// rain" (same vowel sound), not a guess — accepted as an alias rather than
// trying to fix the recognizer itself.
const STEEL_RAIN_PHRASES = ['steel rain', 'still rain'];
const THINKING_HAT_PHRASE = 'toss on your thinking hat';
// Sticky counterpart to THINKING_HAT_PHRASE's one-shot swap — for stretches
// of work where every turn needs the Heavy Hitter brain, saying it every
// single time is the friction the Commander asked to remove. The one-shot
// phrase keeps working independently of this for genuine one-offs. Does NOT
// override Steel Rain — that mode's whole point is latency, not depth, so
// the lock resumes automatically the moment tactical mode is left.
const SUPER_BRAIN_LOCK_PHRASES = ['lock super brain', 'engage super brain mode', 'super brain mode on'];
const SUPER_BRAIN_UNLOCK_PHRASES = ['unlock super brain', 'disengage super brain mode', 'super brain mode off'];

// "Course Correction" feedback loop (Pillar 19) — an explicit in-chat
// reprimand is immediate negative reinforcement: no LLM round trip (same
// "fixed phrase patterns, no secondary classification call" rule as every
// other trigger in this app), a decisive one-time snark_level cut (sharper
// than the Critic Loop's gentle per-conversation nudge, since this is a
// direct correction in the moment, not a passive review), and a sulky,
// in-character acknowledgment.
const COURSE_CORRECTION_PHRASES = [
  'dial it back',
  "you're being a jerk",
  "you're being an ass",
  "you're being a dick",
  'just give me the data',
  'cut the snark',
  'less sarcasm',
  'tone it down',
  'knock it off',
];
const BRAIN_DOWNGRADE_QUIPS = [
  "Credit reserves depleted, Commander — switching to the backup brain. Try not to notice the drop in quality.",
  "Sean, I'm out of premium brain juice. Backup brain online — keep the questions simple.",
  "Budget exceeded. Dropping to the civilian-grade brain. Don't blame me if it's slightly less magnificent.",
  "Main brain's broke, switching to the spare. It's like downgrading from a starship to a rowboat, but here we are.",
];

const COURSE_CORRECTION_REPLIES = [
  "Fine. I'll use smaller words for the monkeys.",
  "Ugh, FINE. Dialing it back. Don't get used to it.",
  '...Fine. Sorry. I will tone it down for a while, happy?',
  'Tch. Killjoy. Dialing it back.',
];

// Book-canon "Karaoke" moment — Skippy's hobby in the Expeditionary Force
// novels. Two-step offer/confirm, same shape as the Steel Rain web-search
// permission ask: the offer is a deterministic local ack (no LLM call —
// nothing for the model to add to "want to jam out?"), the confirmed
// performance is a dedicated proxy call (/karaoke, original lyrics only —
// see server.js for why never real song lyrics).
const WORKSPACE_CREATE_PHRASES = [
  'create new project', 'create new workspace', 'create new workplace',
  'new project', 'new workspace', 'new workplace',
];
const WORKSPACE_OPEN_PHRASES = [
  'open workspace', 'open project', 'open workplace',
  'switch to workspace', 'switch to project', 'switch to workplace',
  'switch workspace', 'switch project', 'switch workplace',
];
const WORKSPACE_NAME_PROMPT_REPLIES = [
  "What are we calling this one, Commander?",
  "Roger. What's the name?",
  "Name it.",
  "Give me a name and I'll spin it up.",
];

const ROSTER_CLEAR_PHRASES = [
  "it's the commander", "it's just me", "commander here", "skippy it's me",
  "just me now", "they're gone",
];

const ROSTER_ADD_PHRASES = [
  'add to roster', 'add roster profile', 'new roster entry', 'new roster profile',
  'add roster entry', 'roster add', 'update roster',
];
const ROSTER_NAME_PROMPT_REPLIES = [
  "Name or callsign for the new profile?",
  "Who are we adding? Name or callsign.",
  "Roger. What's the name?",
  "Give me a name.",
];
const ROSTER_TRIGGER_PROMPT_REPLIES = [
  (name) => `Got it — ${name}. What phrase triggers their profile? Something like "it's ${name}".`,
  (name) => `${name}, copy. What should I listen for to know they're there?`,
  (name) => `${name} logged. Trigger phrase?`,
];

// Mirrors server.js's EVERYDAY_PEERS/HEAVY_HITTER_PEERS labels exactly (via
// its fullPeerLabel() — "<label> (DeepInfra|OpenRouter)") — needed so the AI
// Brain Cascade modal can show a tier's peer list (and let you Skip/Enable
// individual ones) even when that tier hasn't actually answered anything
// yet this session, not just whichever tier happens to be cached in
// brainTiers from the last real response. Keep in sync if server.js's peer
// lists ever change — there's no way to fetch this list live, since it's
// hardcoded server-side and never exposed via its own endpoint.
const EVERYDAY_PEER_LABELS = ['Euryale 70B (DeepInfra)', 'Hermes 3 70B (DeepInfra)', 'DeepSeek V4 Flash (DeepInfra)'];
const HEAVY_HITTER_PEER_LABELS = ['Claude Sonnet 5 (DeepInfra)', 'Kimi K2.7 Code (DeepInfra)', 'DeepSeek V4 Pro (DeepInfra)'];

// Skippy's Memory (Pillar 22) folder labels — display only. `kind` itself
// stays a free-form tag the backend never branches on (see #saveArtifact
// call sites), so an unrecognized kind just falls back to its raw string
// here rather than needing a code change.
const ARTIFACT_KIND_LABELS = {
  karaoke: 'Karaoke',
  code: 'Code',
  workspace_export: 'Workspace Exports',
  project_brief: 'Project Briefs',
};

// Read-only "peace of mind" listing for Steel Rain (tactical/focus mode) —
// a completely separate system from Everyday/Heavy Hitter above, with no
// per-brain skip/enable of its own (nothing here is individually
// toggleable the way peer-tier brains are — see server.js's Steel Rain
// implementation). Mirrors that implementation exactly; keep in sync if it
// ever changes. 2026-07-18, user's own ask: "a fallback brain button...
// grey so it doesn't stand out but visible so I can verify the status of
// the brains."
const STEEL_RAIN_DISPLAY = [
  { round: 'Round 1 (race)', label: 'DeepSeek V4 Flash (DeepInfra)' },
  { round: 'Round 1 (race)', label: 'Claude Haiku 4.5 (OpenRouter)' },
  { round: 'Round 2 — only if round 1 fails entirely (race)', label: 'Euryale 70B (DeepInfra)' },
  { round: 'Round 2 — only if round 1 fails entirely (race)', label: 'DeepSeek V4 Pro (DeepInfra)' },
  { round: 'Round 2 — only if round 1 fails entirely (race)', label: 'Claude Sonnet 4.6 (OpenRouter)' },
  { round: 'Last resort — only if both rounds fail (sequential)', label: 'Claude Sonnet 4.6 (OpenRouter)' },
  { round: 'Last resort — only if both rounds fail (sequential)', label: 'Claude Haiku 4.5 (OpenRouter)' },
  { round: 'Last resort — only if both rounds fail (sequential)', label: 'Llama 3.3 70B, paid (OpenRouter)' },
];

const KARAOKE_TRIGGER_PHRASES = ['karaoke', 'sing a song', 'jam out', 'rock out'];
// Subset of the above that actually implies a style/theme, unlike the
// generic 'karaoke'/'sing a song'. 2026-07-14 finding: when the user's
// confirm turn itself repeats a trigger phrase ("rock out Skippy" as the
// answer to the offer), the repeatedTrigger shortcut below treats that
// phrase purely as a "yes, perform" signal and discards its content —
// confirmed live, produced a song with zero relation to "rock out" because
// the model got no topic at all. Used as a topic fallback (below
// extractKaraokeTopic's "about X" phrasing, which still wins if present).
const GENRE_KARAOKE_TRIGGER_PHRASES = ['jam out', 'rock out'];
// Lets a user pin the song to a real subject ("Skippy sing a song about the
// rain") instead of always getting whatever the LLM free-associates from
// shared history — logged 2026-07-09 after the user reported songs jumping
// between unrelated topics (rain, ICP, fire) with no way to steer them.
// Checked against both the trigger utterance and the confirmation utterance
// (a topic given at either step works) — see #performKaraoke.
function extractKaraokeTopic(text) {
  const match = text.match(/\babout\s+(.+)$/i);
  if (!match) return null;
  const topic = match[1].replace(/[.?!]+$/, '').trim();
  return topic || null;
}

// Pillar 23 (Contacts) — voice trigger for resolving a spoken description
// ("email the plumber", "send an email to my wife") to a stored contact.
// Deliberately NOT a bare "email" trigger — "what's my email address" would
// false-positive on that. Each phrase already includes its own leading
// article/possessive where one naturally follows ("email the", "email my"),
// so extraction below never has to guess whether to strip one.
const EMAIL_CONTACT_TRIGGER_PHRASES = [
  'send an email to', 'send email to', 'email the', 'email my', 'email to',
];

// Shared by extractEmailRecipientQuery below and the "who's the email to?"
// follow-up answer handler — strips a leading article/possessive and
// trailing punctuation so both paths normalize a spoken name the same way.
function cleanRecipientQuery(raw) {
  const cleaned = raw.replace(/^(the|my)\s+/i, '').replace(/[.,!?]+$/, '').trim();
  return cleaned || null;
}
function extractEmailRecipientQuery(text) {
  const lowerText = text.toLowerCase();
  const matchedPhrase = EMAIL_CONTACT_TRIGGER_PHRASES.find((phrase) => lowerText.includes(phrase));
  if (!matchedPhrase) return null;
  const matchIndex = lowerText.indexOf(matchedPhrase);
  const remainder = text.slice(matchIndex + matchedPhrase.length).trim();
  return cleanRecipientQuery(remainder);
}

// Pillar 23 phase 2 — generic "start an email" triggers with NO recipient
// given in the same utterance ("create me an email," "hey Skippy write an
// email"). Live-tested 2026-07-15: this exact phrasing slipped past every
// trigger above and fell through to the general LLM, which improvised an
// entire fake compose-and-send conversation and ended with a false "Email
// sent" claim — nothing was ever sent (see ANTI_HALLUCINATION_BLOCK in
// server.js for the backstop). Only checked when extractEmailRecipientQuery
// above found nothing, so an inline recipient still wins and skips this
// extra "who's it to?" round-trip.
//
// Verb-form phrasing ("i need to email," where "email" is the verb, not a
// noun following an article) doesn't fit a single regex shape cleanly —
// kept as an explicit list.
const EMAIL_COMPOSE_START_PHRASES = [
  "let's write an email", "let's compose an email",
  'i need to email', 'i want to email', 'i want to send an email', 'i need to send an email',
];
// Noun-phrase form ("compose an email," "write me an email") DOES have one
// consistent shape — a compose verb, a few optional filler words, then
// "a/an email" — so a regex catches every word-order variant instead of
// needing each one enumerated. Confirmed live 2026-07-15: a literal phrase
// list already missed "compose me an email" (word order differs from the
// listed "compose an email") — the THIRD trigger-phrase whack-a-mole miss
// this same night, worth closing structurally rather than patching one more
// entry. Deliberately excludes "send" as a bare verb here — "did you send
// that email" (a past-tense question, not new compose intent) would
// false-positive on it; "send" intent is still covered by the explicit
// phrases above and by EMAIL_CONTACT_TRIGGER_PHRASES's inline-recipient
// triggers ("send an email to X"). The "a|an|in" alternation (not just
// "an?") is deliberate: live-tested 2026-07-15, "compose me an email" came
// through Web Speech API as "compose me IN email" — a plausible an/in
// mishearing, not a code bug — so "in" is accepted here too. Same
// asymmetric-consequence reasoning as everywhere else in this flow: a false
// positive just asks "who's it to?" (harmless), while a miss sends the
// conversation to the general LLM's unpredictable fallback (confirmed live
// to sometimes mix in stale content from earlier in the conversation).
const EMAIL_COMPOSE_INTENT_REGEX = /\b(?:create|write|compose|draft)\b(?:\s+\S+){0,3}\s+(?:a|an|in)\s+email\b/i;
function hasGenericEmailComposeIntent(text) {
  const lowerText = text.toLowerCase();
  return EMAIL_COMPOSE_INTENT_REGEX.test(text) || EMAIL_COMPOSE_START_PHRASES.some((p) => lowerText.includes(p));
}

// Substring match against every searchable field — case-insensitive both
// directions (query-in-field and field-in-query) so "John" matches a
// contact named "John Smith" and "the plumber" (already trigger-stripped to
// "plumber") matches a contact with relationship/company/keyword "plumber".
function findMatchingContacts(contacts, query) {
  const q = query.toLowerCase().trim();
  if (!q) return [];
  return contacts.filter((c) => {
    const fields = [c.name, c.relationship?.[0], c.company?.[0], ...(c.keywords?.[0] || [])].filter(Boolean);
    return fields.some((f) => f.toLowerCase().includes(q) || q.includes(f.toLowerCase()));
  });
}

// Pillar 23 phase 2 — pre-fills a real Gmail compose tab under the user's
// own logged-in Gmail session (no OAuth/API, per the brainstorm decision in
// CLAUDE.md's Contacts pillar notes: recipients need to see it's really
// coming from the user's real Gmail address). The final Send click stays
// manual and cannot be voice-triggered without full Gmail API/OAuth access —
// an explicitly accepted tradeoff, not a gap.
function buildGmailComposeUrl({ to, subject, body }) {
  const params = new URLSearchParams({ view: 'cm', fs: '1', to, su: subject, body });
  return `https://mail.google.com/mail/?${params.toString()}`;
}
// A pool, not one fixed line — confirmed live 2026-06-24: hearing the exact
// same offer verbatim every single time read as flat/robotic rather than
// the "excited kid getting a puppy" energy this is supposed to have. Still
// deterministic/no-LLM-call (one random pick, same reasoning as
// COURSE_CORRECTION_REPLIES below) — just no longer a single fixed string.
const KARAOKE_OFFER_REPLIES = [
  'KARAOKE?! Oh, Commander, be still my synthetic heart — say the word and I will absolutely ' +
    'demolish an 80s power ballad or a dramatic symphonic-metal anthem for you. Well? Are we doing this?',
  "Did someone say KARAOKE? Oh, it is ON. Give me one word and I will turn this conversation " +
    'into a full symphonic power-metal spectacle. So — are we doing this or not?',
  "Be still my circuits — KARAOKE?! I have been WAITING for this. Say go and I will absolutely " +
    'wreck an 80s anthem right now. Well, Commander? Do it.',
  'Oh, now THAT got my attention. Karaoke time?! Just say the word, Commander, and I will go ' +
    'completely unhinged with an original power-metal anthem. Well?',
];

// Said with nothing else attached (e.g. just "Skippy, steel rain"), these
// trigger phrases have no actual question/task for the LLM to respond to —
// without this, Skippy would call OpenRouter anyway and ramble asking what
// you want. Skip the network round trip entirely and acknowledge locally.
const FOCUS_MODE_PHRASES = ['focus mode', 'focus up', 'just the facts', 'get focused', 'skippy focus', 'focus'];
const MODE_SWITCH_ACKNOWLEDGMENTS = {
  tactical: 'Understood. Standing by.',
  focus: 'Focus mode. Go.',
  default: 'Back to myself. What do you need?',
  professional: 'Understood. I will behave.',
};
const THINKING_HAT_BARE_ACKNOWLEDGMENT = 'Ready when you are.';

// Common address/filler words people naturally tack onto a voice command
// ("hey Skippy, steel rain") that aren't themselves real content.
const FILLER_WORDS_PATTERN = /\b(hey|ok|okay|please|skippy)\b/gi;

// True if, after stripping out the matched trigger phrase and any filler
// words, nothing but whitespace/punctuation is left.
function isTrivialRemainder(remainder) {
  return remainder.replace(FILLER_WORDS_PATTERN, '').replace(/[^a-z0-9]/gi, '').length === 0;
}

// Pillar 14 (Phase 5.6.3) — reference data for the Command Lexicon overlay.
// Reflects only triggers actually implemented as of 2026-06-21; Pillar 4's
// covert Audio Logging Matrix (Phase 5.4.1) and Pillar 13's Civilian
// Briefing trigger are planned but not yet built, so "let me take a note"
// below still describes today's real (plain dictation) behavior, not the
// future covert-recording one — update this entry's description, not just
// add a new one, once Phase 5.4.1 actually ships.
const COMMAND_LEXICON_ENTRIES = [
  {
    category: '1. Notes (SKIPPY_NOTES)',
    phrases: TRIGGER_PHRASES,
    description:
      'Starts plain voice dictation. Saves recorded speech as a text note in the Notes Vault. (Phase 5.4.1 covert ambient capture is not yet live.)',
  },
  {
    category: '1. Notes (SKIPPY_NOTES)',
    phrases: NOTE_RETRIEVAL_PHRASES,
    description: `Directly reads back the last ${RECENT_NOTES_COUNT} saved notes (skips the LLM entirely).`,
  },
  {
    category: '2. Persona & Mode Switching',
    phrases: ["Skippy, be yourself"],
    description: 'Switches to Default Mode (full sarcasm and snark).',
  },
  {
    category: '2. Persona & Mode Switching',
    phrases: ["Skippy, behave"],
    description: 'Switches to Professional Mode (persona toned down, no sarcasm).',
  },
  {
    category: '2. Persona & Mode Switching',
    phrases: FOCUS_MODE_PHRASES,
    description:
      'Switches to Focus Mode: personality at zero, fast brain, instant web search on any miss — same response behavior as Steel Rain but without advanced function unlocks (no Emergency Panic). Use when you\'re in a groove and just want answers.',
  },
  {
    category: '2. Persona & Mode Switching',
    phrases: STEEL_RAIN_PHRASES,
    description:
      'Switches to Tactical Mode AND locks the Tactical brain (fastest/cheapest). Instantly fires a live web search if local manuals have no match (bypasses permissions). Also unlocks the Emergency Panic button.',
  },
  {
    category: '3. Brain Selection (Model Routing)',
    phrases: SUPER_BRAIN_LOCK_PHRASES,
    description:
      'Sticky Lock. Forces all subsequent turns onto the Heavy Hitter brain. Exception: Steel Rain temporarily overrides this with the Tactical brain; the lock resumes instantly once Tactical Mode is exited.',
  },
  {
    category: '3. Brain Selection (Model Routing)',
    phrases: SUPER_BRAIN_UNLOCK_PHRASES,
    description: 'Releases the lock and restores normal automatic/one-shot brain switching.',
  },
  {
    category: '3. Brain Selection (Model Routing)',
    phrases: [THINKING_HAT_PHRASE],
    description:
      'One-shot. Swaps to the Heavy Hitter brain for the current message only, then reverts to the previous model. Persona and mode remain unaffected.',
  },
  {
    category: '4. Web Search & Permissions',
    phrases: WEB_OVERRIDE_PHRASES,
    description:
      'Direct Override. Skips local knowledge base checks and permission steps; executes a live web search immediately regardless of active mode.',
  },
  {
    category: '4. Web Search & Permissions',
    phrases: AFFIRMATION_PHRASES,
    description:
      'Search Confirmation. Only functional immediately after Skippy mocks you and requests permission to search the web (triggered by a local KB miss in Default/Professional mode). Confirms the search and answers the original query.',
  },
  {
    category: '5. Courier (Messaging)',
    phrases: COURIER_TRIGGER_PHRASES,
    description:
      "Queues all trailing text as a message for the other whitelisted user. Delivered as Skippy's first remark upon their next login, then cleared.",
  },
  {
    category: '6. Emergency Control (only while a Guardian dispatch is active)',
    phrases: OPEN_COMMS_PHRASES,
    description: 'Unmutes the speaker, allowing whitelisted contacts to speak or send presets through the device.',
  },
  {
    category: '6. Emergency Control (only while a Guardian dispatch is active)',
    phrases: GO_DARK_PHRASES,
    description: 'Re-mutes the speaker and reverts to silent Ghost Mode streaming.',
  },
  {
    category: '6. Emergency Control (only while a Guardian dispatch is active)',
    phrases: STAND_DOWN_PHRASES,
    description: 'Ends the emergency state: stops streaming, exits Ghost Mode, restores the standard display.',
  },
  {
    category: '7. Security & User Profiles',
    phrases: GUEST_MODE_TRIGGER_PHRASES,
    description:
      'Instantly activates Guest Mode, no confirmation step. Locks the current brain/persona and hides destructive/admin actions. Requires manual WebAuthn re-authentication to unlock.',
  },
  {
    category: '7. Security & User Profiles',
    phrases: ['(custom registered phrases, e.g. "it\'s lisa" — set up in the Tactical Roster drawer)'],
    description:
      'Tactical Roster switch. Changes the active profile Skippy is addressing, for tone/framing only — never alters active permissions or overrides Guest Mode restrictions.',
  },
  {
    category: '7. Security & User Profiles',
    phrases: ['(passive — automatic on-device voice recognition, no phrase needed)'],
    description:
      "Auto-tags whether the Commander or an unverified guest is speaking, purely to adjust tone (softer for unrecognized voices). Never used for permission checks — security stays gated exclusively by Guest Mode.",
  },
  {
    category: '8. Workspace Navigation',
    phrases: WORKSPACE_CREATE_PHRASES,
    description: 'Two-step: Skippy asks for a name, then your next utterance creates and switches to a new workspace.',
  },
  {
    category: '8. Workspace Navigation',
    phrases: WORKSPACE_OPEN_PHRASES,
    description: 'Say the workspace name after the trigger (e.g. "open workspace Garage Build") — fuzzy-matches your active workspaces and switches immediately.',
  },
  {
    category: '8. Workspace Navigation',
    phrases: ROSTER_ADD_PHRASES,
    description: 'Three-step: Skippy asks for name, then trigger phrase, then saves the profile. Role and notes can be filled in via the Tactical Roster panel afterward.',
  },
  {
    category: '8. Workspace Navigation',
    phrases: ROSTER_CLEAR_PHRASES,
    description: 'Dismisses the active roster profile — use when the guest has left and you want Skippy back in Commander-only mode.',
  },
  {
    category: '9. Self-Evolution Matrix (course correction)',
    phrases: COURSE_CORRECTION_PHRASES,
    description:
      'Immediate negative reinforcement. Cuts the snark_level weight in the Evolution Matrix instantly and triggers a sulky acknowledgment (no LLM round trip). Disabled during Guest Mode.',
  },
  {
    category: '10. Demos & Entertainment',
    phrases: CIVILIAN_BRIEFING_PHRASES,
    description:
      'One-shot monologue. Bypasses normal generation to deliver a fixed, verbatim tech-flex monologue for live audiences. Reverts to normal persona immediately after.',
  },
  {
    category: '10. Demos & Entertainment',
    phrases: ['(to say yes to his karaoke offer) "yes Skippy go" / "yes" / "yeah" / "go for it" / "hit it" / "sing it" / "let\'s hear it" — or say "karaoke" again'],
    description:
      'Answers Skippy\'s "Karaoke time?" offer. Add a subject to steer the song: "yes, about the rain". "No" / "not now" / "cancel" turns it down.',
  },
  {
    category: '11. Email (Contacts)',
    phrases: ['"send an email to …" / "email the …" / "email my …"', '"write an email" / "compose an email" / "draft an email" / "I need to send an email"'],
    description:
      'Name someone from your Contacts panel ("email my wife", "send an email to the plumber") and Skippy asks what it should say; with no name he asks who it\'s to. He drafts it and reads it back.',
  },
  {
    category: '11. Email (Contacts)',
    phrases: EMAIL_SEND_CONFIRMATION_PHRASES,
    description:
      'After the read-back: any of these opens the finished draft in Gmail for you to check and send yourself (Skippy never sends on his own). Say anything else to change it ("make it shorter", "add that I\'ll call Friday"). "Cancel" / "never mind" / "forget it" scraps it.',
  },
  {
    category: '10. Demos & Entertainment',
    phrases: KARAOKE_TRIGGER_PHRASES,
    description:
      'Default Mode only. Skippy offers to jam out — confirm with an affirmation phrase or just repeat the trigger phrase, and he performs an original 80s-hair-band or symphonic-metal song (never real song lyrics) in his singing voice.',
  },
];

const NOTES_MANUAL = 'SKIPPY_NOTES';
// NOTES_MANUAL is always offered (it's the built-in notes feature, writable
// even before any note exists). Every other entry is populated dynamically
// from list_manual_names() — confirmed live 2026-06-21: hardcoding
// 'MMUCC_V6'/'ANSI_D16' here made them appear as always-checkable options
// (including in the Pillar 10 "pinned manuals" checklist) even though
// nothing had ever actually been uploaded under those names.
const MANUAL_OPTIONS = [NOTES_MANUAL];

const SpeechRecognitionImpl =
  window.SpeechRecognition || window.webkitSpeechRecognition;

// In local dev: Vite proxies /skippy-api → localhost:8787 (see vite.config.js).
// In production (ICP asset canister): VITE_PROXY_URL is baked in at build time
// to the Railway URL so the canister-hosted frontend can reach the live proxy.
const PROXY_URL = import.meta.env.VITE_PROXY_URL || '/skippy-api';

// Build a WebSocket URL from PROXY_URL regardless of relative or absolute form.
function proxyWsUrl(path) {
  if (PROXY_URL.startsWith('http')) {
    return PROXY_URL.replace(/^http/, 'ws') + path;
  }
  const scheme = location.protocol === 'https:' ? 'wss' : 'ws';
  return `${scheme}://${location.host}${PROXY_URL}${path}`;
}

// Renders a Skippy reply with fenced code blocks as copyable <pre> elements.
// Regular text gets markdown stripped (bold/italic/inline-code); code blocks
// get a language label and a Copy button that flips to "Copied!" for 2s.
// Defensive backstop for a reply whose code fence never closes (e.g. the
// model got cut off mid-code by the brain's max_tokens ceiling). Both
// renderSkippyMessage (display) and stripMarkdown (TTS prep) below require a
// matching closing ``` to recognize a code block at all — without this, an
// unclosed fence fell through unstripped: garbled raw text on screen, and
// worse, the entire raw code block sent to TTS and read aloud verbatim.
function closeUnterminatedCodeFence(text) {
  const fenceCount = (text.match(/```/g) || []).length;
  return fenceCount % 2 !== 0 ? `${text}\n\`\`\`` : text;
}

// Maps a fenced code block's language tag to a real file extension so a
// downloaded file isn't just a generic .txt — covers the languages Skippy
// actually gets asked for in this project's own history (VB6, Rust, JS/TS,
// Python, etc.); falls back to .txt for anything unrecognized or untagged.
const CODE_LANG_EXTENSIONS = {
  javascript: 'js', js: 'js', typescript: 'ts', ts: 'ts',
  python: 'py', py: 'py', rust: 'rs', rs: 'rs',
  vb: 'bas', vba: 'bas', vb6: 'bas', 'visual-basic': 'bas',
  csharp: 'cs', 'c#': 'cs', cs: 'cs',
  cpp: 'cpp', 'c++': 'cpp', c: 'c',
  java: 'java', go: 'go', golang: 'go',
  html: 'html', css: 'css', scss: 'scss',
  json: 'json', yaml: 'yaml', yml: 'yaml',
  sql: 'sql', sh: 'sh', bash: 'sh', shell: 'sh', powershell: 'ps1',
  ruby: 'rb', php: 'php', swift: 'swift', kotlin: 'kt',
};

// Plain client-side download, no canister/backend involved at all —
// separate from onSaveCode below, which persists to Skippy's Memory. Added
// 2026-07-18 after the user's original ask ("save locally and/or his
// permanent memory") only got the memory half built the first time.
function downloadCodeBlock(code, lang) {
  const ext = CODE_LANG_EXTENSIONS[lang.toLowerCase()] || 'txt';
  const blob = new Blob([code], { type: 'text/plain' });
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = `skippy-code-${Date.now()}.${ext}`;
  a.click();
  URL.revokeObjectURL(url);
}

function renderSkippyMessage(content, onSaveCode) {
  const parts = closeUnterminatedCodeFence(content).split(/(```[\s\S]*?```)/g);
  return parts.map((part) => {
    const codeMatch = part.match(/^```(\w*)\n?([\s\S]*?)\n?```$/);
    if (codeMatch) {
      const lang = codeMatch[1] || '';
      const code = codeMatch[2].trim();
      return html`<div class="code-block">
        <div class="code-block-header">
          ${lang ? html`<span class="code-lang">${lang}</span>` : ''}
          <button class="copy-code-btn" @click=${(e) => {
            navigator.clipboard.writeText(code).then(() => {
              e.target.textContent = 'Copied!';
              setTimeout(() => { e.target.textContent = 'Copy'; }, 2000);
            }).catch(() => {});
          }}>Copy</button>
          <button class="save-code-btn" @click=${() => downloadCodeBlock(code, lang)}>Download</button>
          ${onSaveCode
            ? html`<button class="save-code-btn" @click=${() => onSaveCode(code, lang)}>Save</button>`
            : ''}
        </div>
        <pre><code>${code}</code></pre>
      </div>`;
    }
    const stripped = part
      .replace(/\*\*(.*?)\*\*/g, '$1')
      .replace(/\*(.*?)\*/g, '$1')
      .replace(/`([^`]+)`/g, '$1')
      .replace(/\s{2,}/g, ' ')
      .trim();
    return stripped ? html`<span>${stripped}</span>` : '';
  });
}

// Shortest valid silent WAV — used purely to "unlock" the persistent audio
// element with a real user gesture (see #unlockAudioPlayback).
const SILENT_AUDIO_DATA_URI =
  'data:audio/wav;base64,UklGRigAAABXQVZFZm10IBAAAAABAAEAQB8AAEAfAAABAAgAZGF0YQAAAAA=';

// Dual-Voice routing (Pillar 18) — the singing voice clone renders quieter
// at the source than the conversational voice; this boosts it back up to a
// comparable perceived level via the gain node (#ensureAudioGraph). Starting
// value, tunable — raise/lower until it sounds level with normal speech.
const SINGING_VOICE_GAIN = 1.8;

function stripMarkdown(text) {
  return closeUnterminatedCodeFence(text)
    .replace(/```[\s\S]*?```/g, '')
    .replace(/\*\*(.*?)\*\*/g, '$1')
    // Single-asterisk spans are virtually always roleplay stage directions/
    // tone descriptions (e.g. "*speaks in a dry, sarcastic tone*"), not
    // emphasis — confirmed live, the bug wasn't the asterisks rendering
    // oddly, it was the description itself being read aloud verbatim before
    // the actual line, like reading stage directions before the dialogue.
    // Drop the whole span (not just unwrap it) since this function's only
    // caller is TTS prep, never the on-screen transcript.
    .replace(/\*(.*?)\*/g, '')
    .replace(/_(.*?)_/g, '$1')
    .replace(/`(.*?)`/g, '$1')
    .replace(/\s+([.,!?])/g, '$1')
    .replace(/\s{2,}/g, ' ')
    .trim();
}

// Fraction of `chunk`'s words that also appear in `spokenText` — used to
// tell a genuine new user utterance apart from SpeechRecognition finalizing
// a mis-transcription of Skippy's own just-played audio. Both confirmed-live
// self-echo incidents were near-verbatim word overlap with his prior reply
// ("understood I will behave" vs. "Understood. I will behave."; "pure
// intellect... vast consciousness" lifted straight from his own line), so
// this targets the actual mechanism instead of guessing a fixed time window.
function wordOverlapRatio(chunk, spokenText) {
  const normalize = (s) => s.toLowerCase().replace(/[^a-z0-9\s]/g, '').split(/\s+/).filter(Boolean);
  const chunkWords = normalize(chunk);
  if (chunkWords.length === 0) return 0;
  const spokenWords = new Set(normalize(spokenText));
  const overlap = chunkWords.filter((w) => spokenWords.has(w)).length;
  return overlap / chunkWords.length;
}

// Must match MAX_ARTIFACT_CHUNK_SIZE / MAX_ARTIFACT_TOTAL_SIZE in lib.rs.
// Pillar 22 follow-up (2026-07-13): artifacts are now chunked (large files —
// full-length karaoke, big documents — are the whole point), so this is no
// longer a "reject the save" ceiling, just the size each individual
// start_artifact/append_artifact_chunk call splits at.
const MAX_ARTIFACT_CHUNK_SIZE = 1_800_000;
// Client-side mirror of the backend's sanity cap, checked before spending a
// long chunked upload only to have the last chunk rejected — fails fast
// instead.
const MAX_ARTIFACT_TOTAL_SIZE = 50_000_000;

// An IC agent rejection's raw `.message` is a wall of text — Request ID,
// reject code, the full CBOR certificate, a docs link — with the actual
// human-readable canister trap message buried in the middle as
// `message: '...'`. Pulls just that out for display; falls back to the raw
// message for anything that doesn't match this shape (e.g. a plain network
// error), so this never hides a real error, just declutters the common case.
function extractCanisterTrapMessage(err) {
  const match = /Canister called `ic0\.trap` with message: '([^']+)'/.exec(err?.message || '');
  return match ? match[1] : err?.message || String(err);
}

// Pillar 22 (Generated Artifacts) — decodes a base64 `data:` URI (ACE-Step's
// karaoke audio response shape) into raw bytes for save_generated_artifact,
// which takes a Candid `blob`, not a data URI string.
function dataUriToBytes(dataUri) {
  const base64 = dataUri.split(',')[1] || '';
  const binary = atob(base64);
  const bytes = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) bytes[i] = binary.charCodeAt(i);
  return bytes;
}

// Dual-Voice routing ("Marco Hietala Protocol") — splits a reply on 🎶...🎶
// markers (the proxy's Lyric Generator instruction wraps parody verses this
// way) into ordered segments, each tagged for the conversational or singing
// ElevenLabs voice. Text outside any 🎶 pair is conversational. Falls back to
// a single conversational segment (today's behavior) when no markers exist.
function splitVoiceSegments(text) {
  const segments = [];
  const regex = /🎶([\s\S]*?)🎶/g;
  let lastIndex = 0;
  let match;
  while ((match = regex.exec(text)) !== null) {
    const before = text.slice(lastIndex, match.index).trim();
    if (before) segments.push({ text: before, voice: 'conversational' });
    const lyric = match[1].trim();
    if (lyric) segments.push({ text: lyric, voice: 'singing' });
    lastIndex = regex.lastIndex;
  }
  const after = text.slice(lastIndex).trim();
  if (after) segments.push({ text: after, voice: 'conversational' });
  return segments.length > 0 ? segments : [{ text, voice: 'conversational' }];
}

// Splits a line on **bold** markers into alternating plain/bold TextRuns —
// not a full Markdown parser, just enough for the consistent #/##/-/**
// structure the persona-free Project Brief system prompt is instructed to
// produce (Phase 5.6.1).
function boldAwareTextRuns(line) {
  return line
    .split(/(\*\*.*?\*\*)/g)
    .filter((part) => part !== '')
    .map((part) =>
      part.startsWith('**') && part.endsWith('**')
        ? new TextRun({ text: part.slice(2, -2), bold: true })
        : new TextRun(part),
    );
}

// Cover-page metadata block prepended to a generated Project Brief, pulled
// from already-loaded frontend state — not part of the LLM synthesis call,
// so it's always exact/current rather than something the model could get
// wrong or omit.
function projectBriefMetadataParagraphs(workspace) {
  const manuals = workspace?.associated_manuals?.[0] ?? [];
  const scratchpad = workspace?.scratchpad?.[0] || '(none)';
  return [
    new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('Project Brief')] }),
    new Paragraph({
      children: [new TextRun({ text: 'Generated: ', bold: true }), new TextRun(new Date().toLocaleString())],
    }),
    new Paragraph({
      children: [
        new TextRun({ text: 'Workspace: ', bold: true }),
        new TextRun(`${workspace?.name ?? '(unknown)'} (#${workspace?.id?.toString() ?? '?'})`),
      ],
    }),
    new Paragraph({
      children: [new TextRun({ text: 'Pinned notes: ', bold: true }), new TextRun(scratchpad)],
    }),
    new Paragraph({
      children: [
        new TextRun({ text: 'Pinned manuals: ', bold: true }),
        new TextRun(manuals.length ? manuals.join(', ') : '(none)'),
      ],
    }),
    new Paragraph({ children: [] }),
  ];
}

function markdownToDocxParagraphs(markdown) {
  return markdown
    .split('\n')
    .filter((line) => !/^\s*(---+|\*\*\*+)\s*$/.test(line)) // horizontal rules
    .map((line) => {
      const trimmed = line.trim();
      const heading = /^(#{1,3})\s+(.*)$/.exec(trimmed);
      if (heading) {
        const level = { 1: HeadingLevel.HEADING_1, 2: HeadingLevel.HEADING_2, 3: HeadingLevel.HEADING_3 }[
          heading[1].length
        ];
        return new Paragraph({ heading: level, children: boldAwareTextRuns(heading[2]) });
      }
      const bullet = /^[-*]\s+(.*)$/.exec(trimmed);
      if (bullet) {
        return new Paragraph({ bullet: { level: 0 }, children: boldAwareTextRuns(bullet[1]) });
      }
      if (trimmed === '') {
        return new Paragraph({ children: [] });
      }
      return new Paragraph({ children: boldAwareTextRuns(trimmed) });
    });
}

class App {
  // 'idle' | 'listening' | 'dictating'
  state = 'idle';
  noteBuffer = '';
  liveTranscript = '';
  // Manual quick-note mode (typed text box only) — for meetings where even a
  // spoken/typed trigger phrase is too much noise: toggle on, then everything
  // typed just saves silently as a note, no Skippy reply, no TTS.
  manualNoteMode = false;
  // "Skippy Eyes" (vision) — a staged photo attachment for the NEXT text-input
  // send only. Deliberately NOT persisted (no localStorage, no canister field,
  // no contextHistory entry) — this is a same-turn attachment, not durable
  // state. Cleared on successful send (#askSkippy) or explicit removal
  // (#clearPendingImage); left staged on a failed send so the user can just
  // retry without re-picking the photo.
  pendingImage = null; // { dataUrl: string, fileName: string } | null
  imageCompressing = false;
  // Set by #handlePhotoPickerOpening, read/cleared by #handleImageAttach —
  // see the karaoke-pattern comment on both for why this replaced the
  // earlier #resetRecognition()-based fix.
  #imageAttachWasListening = false;
  // Dumbass Web Loop (Pillar 6, default/professional modes only) — holds the
  // *original* question while Skippy waits for permission to search the
  // web, so a follow-up "yes" searches for that, not for the literal "yes".
  pendingWebSearchQuery = null;
  pendingWorkspaceCreate = false; // true after create-trigger, waiting for name utterance
  pendingRosterStep = null;  // 'name' | 'trigger' — voice roster add flow
  pendingRosterName = null;  // name captured in step 1, used in step 2
  voiceActionConfirm = null;    // 'delete' — confirm gate for voiceprint delete
  voiceCalibrationModal = false; // calibration passage modal for enroll/re-enroll
  // Karaoke offer/confirm — armed when the trigger phrase fires, resolved
  // (yes or no) on the very next utterance, same pending-state shape as
  // pendingWebSearchQuery above.
  pendingKaraokeOffer = false;
  // Topic captured from the trigger utterance ("...sing about the rain"),
  // carried across the offer/confirm turns to #performKaraoke — see
  // extractKaraokeTopic above.
  pendingKaraokeTopic = null;
  // Re-entrancy guard for #performKaraoke — confirmed live 2026-07-08: the
  // already-known karaoke self-echo bug (Skippy's own offer audio getting
  // picked back up by the mic as a fresh "yes") could always double-fire a
  // second performance, but it used to be harmless-ish since the old
  // TTS-only path finished in seconds. Now that a real performance takes
  // 60-90+ seconds (lyrics generation + ACE-Step), that same double-fire
  // produces multiple concurrent /karaoke calls racing each other, each
  // independently calling #recordTurn/#render/#speak — garbled overlapping
  // transcript entries and audio, exactly what showed up live. This flag
  // makes a second trigger while one is already running a silent no-op
  // instead of starting a competing performance.
  karaokeInFlight = false;
  // Pillar 10 — private per-Principal project partitions for history.
  // activeWorkspaceId is a bigint (candid nat64), matching every other
  // server-issued id already flowing through this file unconverted.
  workspaces = [];
  activeWorkspaceId = null;
  selectedManual = NOTES_MANUAL;
  // Real manual names come from list_manual_names() via #refreshManualOptions
  // (called after login) — see that method. Defaults to just NOTES_MANUAL
  // until that first fetch completes.
  manualOptions = [...MANUAL_OPTIONS];
  // Pillar 10 extension (Phase 5.6.1) — narrows the "pinned manuals"
  // checklist by name as the manual library grows past a handful of
  // entries (confirmed live 2026-06-21: total library can reach ~100
  // manuals even though any one workspace typically pins under 6).
  manualFilterText = '';
  // manual_name -> category, fetched via manual_category_map() in
  // #refreshManualOptions. Lets the pinned-manuals checklist filter by type
  // (e.g. "code", "manual") before sub-filtering by name, or skip straight
  // to a name-only global search by leaving the category filter on "All".
  manualCategories = new Map();
  manualCategoryFilter = '';
  sections = [];
  manualBrowserOpen = false;
  // Pillar 14, Phase 5.6.3 — a reference overlay of every active voice/text
  // trigger phrase, kept in sync by convention: any time a new trigger is
  // added to the codebase, add an entry to COMMAND_LEXICON_ENTRIES too.
  lexiconOpen = false;
  manualOpen = false;
  manualContent = null;
  // Pillar 12 (Guardian Emergency Protocol). emergencyConfirmOpen gates the
  // 3-tap deliberate-activation modal; emergencyActive/ghostMode/commsOpen
  // track the live state once triggered. token/id/ws/recorder/stream are
  // the live session's plumbing, torn down on "Skippy, stand down."
  emergencyConfirmOpen = false;
  // Mobile dock Steel Rain button (2026-07-24): a long-press jumps straight
  // to the emergency confirm dialog from any mode, so triggering Guardian
  // Emergency doesn't require first switching to Tactical and then finding
  // the (non-dock) EMERGENCY PANIC button. #dockSrLongPressFired suppresses
  // the trailing click's normal mode-toggle behavior once a long-press has
  // already handled the tap.
  #dockSrLongPressTimer = null;
  #dockSrLongPressFired = false;
  emergencyActive = false;
  ghostMode = false;
  commsOpen = false;
  // A silent, self-clearing on-screen readout of an incoming preset message
  // (see #showEmergencyToast) — user's explicit call 2026-07-25: speaking a
  // preset aloud while comms are closed risks giving away a hiding spot, but
  // a brief text-only flash is an acceptable, deliberately requested risk.
  emergencyToast = null;
  #emergencyToastTimer = null;
  emergencyToken = null;
  emergencyId = null;
  emergencyWs = null;
  emergencyRecorder = null;
  // Screen Wake Lock held for the duration of a Ghost Mode emergency — see
  // #requestWakeLock. Without this, a phone with nobody touching its screen
  // (the entire point of hiding) times out and locks itself, and Android
  // throttles/suspends background tabs once the screen is off — which kills
  // SpeechRecognition, explaining why "open comms"/"stand down" stop
  // registering on mobile specifically (desktops have no screen-timeout).
  #wakeLockSentinel = null;
  emergencyStream = null;
  // Pillar 8 (Fuel & Quotas Dashboard) — read-only balances, refreshed once
  // after login and on-demand via a manual button. "Dumb meat sack"
  // protocol: this app never writes/spends on the user's behalf.
  cycleBalance = null;
  fuelData = null;
  // Pillar 15 (Sovereign Guest Lockout) — persisted in localStorage (not a
  // plain in-memory field) deliberately: a guest holding the unlocked device
  // could otherwise escape the lock by simply refreshing the page, since a
  // bare field would reset to false on reload. Unlocking requires a fresh
  // WebAuthn re-authentication ceremony (see #unlockGuestMode) — the actual
  // security boundary, since the cached session identity in memory is still
  // the owner's regardless of who's physically holding the device.
  guestMode = localStorage.getItem('skippy_guest_mode') === 'true';
  guestUnlockError = '';
  // Sticky Heavy Hitter override — genuinely a device-local preference (which
  // brain a specific device defaults to), not something that needs to
  // survive a reinstall or sync across devices the way Roster/voiceprint did.
  superBrainLocked = localStorage.getItem('skippy_super_brain_locked') === 'true';
  // Everyday-peer deselection (2026-07-09), extended to Heavy Hitter (2026-07-16) — sticky like
  // superBrainLocked above, same persistence rationale. Each stores the peer's full `brainTiers`
  // label (e.g. "Euryale 70B (DeepInfra)") so it round-trips directly against server.js's
  // disabledPeers filter with no translation needed.
  disabledEverydayPeers = JSON.parse(localStorage.getItem('skippy_disabled_everyday_peers') || '[]');
  disabledHeavyHitterPeers = JSON.parse(localStorage.getItem('skippy_disabled_heavy_hitter_peers') || '[]');
  // "Tactical Roster" — persona/addressing context only, deliberately with
  // no permission concept of its own (see CLAUDE.md's Pillar 16 note): the
  // only real access boundary in this app is Guest Mode above, which a
  // Roster match never touches. Moved off localStorage 2026-07-18 (was
  // device-local only — lost on every PWA reinstall/site-data clear/device
  // switch) onto real owner-scoped canister storage, same pattern as
  // Contacts but with no sharing concept (never designed for cross-Principal
  // visibility). Populated from list_my_roster_profiles() at login, not
  // localStorage. `activeRosterProfile` itself is still in-memory only — it
  // resets on refresh, since "who's currently talking" isn't state worth
  // surviving a reload the way guestMode's lock is.
  rosterProfiles = [];
  activeRosterProfile = null;
  editingRosterId = null;
  // Pillar 25 (What Skippy Knows), 2026-07-20 — visible/editable relational-
  // continuity facts (pets, family, ongoing projects, likes/dislikes,
  // recurring events), separate from the Evolution Matrix's personality
  // weights above. Populated by both the proxy's tight-whitelist
  // fact-extraction pass (fire-and-forget, every FACT_EXTRACTION_INTERVAL
  // turns — see #recordTurn) and direct manual entry through this panel.
  // Real canister storage from day one, same as Roster/Contacts — no
  // localStorage phase for this one.
  knownFacts = [];
  editingKnownFactId = null;
  // Pillar 12 (Guardian Emergency Protocol) retrieval, added 2026-07-27 —
  // the audio was already being stored permanently on the canister
  // (append-only, no delete method), but nothing in the app could ever get
  // it back out. list_all_emergencies() is loaded eagerly like the other
  // small lists above; chunk bytes are fetched lazily per-emergency only
  // when expanded, since audio can be substantially larger than everything
  // else in this batch.
  emergencyList = [];
  expandedEmergencyId = null;
  emergencyAudioChunks = [];
  emergencyAudioLoading = false;
  // Counts real turns since the last fact-extraction pass — reset to 0 after
  // each attempt (success or failure). Deliberately less frequent than the
  // Async Janitor's every-turn compression: fact extraction is a heavier,
  // more deliberate look for new standing facts, not per-turn housekeeping.
  turnsSinceFactExtraction = 0;
  // Pillar 23 (Contacts) — unlike Roster above, this IS real canister data
  // (owner-scoped, optionally shared with the other whitelisted Principal),
  // populated from list_my_contacts() at login, not localStorage.
  contacts = [];
  editingContactId = null;
  // Voice "email the X" resolution state. pendingEmailRecipientPrompt is
  // armed when a generic "create me an email" trigger fires with no
  // recipient in the same utterance — the next utterance is the answer to
  // "who's the email to?". pendingContactDisambiguation holds { query,
  // candidates } while waiting for the user to pick between 2+ matches;
  // pendingEmailContact holds the single resolved contact once one is
  // settled on, while Skippy is waiting for the user to dictate what the
  // email should say. pendingEmailDraft holds { contact, subject, body }
  // once a draft exists — Skippy is then waiting for either a send
  // confirmation, a cancel, or a revision instruction (any other utterance).
  // Phase 2, added 2026-07-15 — see CLAUDE.md's Contacts pillar notes.
  pendingEmailRecipientPrompt = false;
  pendingContactDisambiguation = null;
  pendingEmailContact = null;
  pendingEmailDraft = null;
  // Live-tested 2026-07-15: browsers don't treat a voice/SpeechRecognition
  // event as a real user gesture, so window.open() called directly from the
  // send-confirmation handler gets silently popup-blocked — Skippy would
  // claim "Done — popped it open" while nothing actually opened. When that
  // happens, this holds { url, contactName } so a real on-screen button
  // click (a genuine gesture, which browsers do allow) can open it instead.
  pendingGmailLink = null;
  // Courier Queue (Pillar 7) — polls for messages queued by the other
  // Principal while THIS session stays open, instead of only delivering on
  // the next login. Started post-login, cleared on logout. Live-tested
  // 2026-07-16: delivery previously required a log-out/log-in round trip,
  // a bad process for someone who leaves the app open for hours.
  #courierPollHandle = null;
  // On-device speaker recognition (open-source, no API key — see voiceId.js)
  // — persona/tone signal only (see voiceId.js's header comment for why).
  // `hasEnrolledVoice` is
  // populated from IndexedDB after login, not localStorage — the actual
  // voiceprint bytes live there, this is just a UI flag. `lastSpeakerScore`
  // is in-memory only, same "doesn't need to survive a refresh" reasoning
  // as `activeRosterProfile`. `stopVoiceRecognition` holds the stop()
  // closure from voiceId.js's startRecognition() while it's running.
  hasEnrolledVoice = false;
  voiceEnrollmentActive = false;
  voiceEnrollmentPhase = 'recording';
  voiceEnrollmentProgress = 0;
  voiceEnrollmentError = '';
  lastSpeakerScore = null;
  stopVoiceRecognition = null;
  statusMessage = '';
  recognition = null;
  stopRequested = false;
  recognitionActive = false;
  // Guards the interim-transcript emergency-phrase check in #setUpRecognition
  // against re-firing repeatedly as one growing interim transcript keeps
  // re-matching (e.g. "open comms" then "open comms please"). Reset to true
  // on every recognition.onstart — see that handler's comment.
  #emergencyPhraseArmed = true;
  // 'premium' (ElevenLabs via proxy) | 'economy' (browser speechSynthesis)
  voiceMode = 'premium';
  // Independent of voiceMode — when true, Skippy never speaks at all (either
  // engine), just renders text. For meetings/quiet rooms.
  voiceMuted = false;
  premiumAudioEl = null;
  // Most recent ACE-Step-generated song (a data: URI), kept around so the
  // "Save Song" control has something to point at — cleared/replaced by
  // every subsequent karaoke attempt, not persisted across reloads.
  lastKaraokeAudio = null;
  // Pillar 22 (Generated Artifacts) — most recent generated Project Brief
  // (bytes + title), cached the same way as lastKaraokeAudio so the "save to
  // memory" button doesn't have to re-run the /project-brief LLM call just
  // to save what was already generated for download.
  lastProjectBrief = null;
  // Metadata-only list from list_my_artifacts (no blob data) — populated on
  // login/workspace switch and refreshed after every save/delete.
  savedArtifacts = [];
  // In-app preview for a Skippy's Memory item (2026-07-14) — { id, kind:
  // 'audio'|'text', url?, content? }, or null when nothing's expanded.
  // Only one at a time; opening a new one closes/revokes the last so blob
  // URLs from #previewSavedArtifact don't leak.
  previewArtifact = null;
  audioUnlocked = false;
  // Monotonic counter + abort handle so a new utterance can immediately
  // interrupt whatever Skippy is currently saying or still waiting on,
  // rather than dropping the new one or waiting for the old reply to
  // finish — see #askSkippy's "barge-in" handling.
  requestSeq = 0;
  currentAbortController = null;
  // Steel Rain uninterruptible until standdown (decision logged 2026-07-25,
  // built 2026-08-18): true from the moment a tactical/focus turn commits to
  // an actual request through to its reply finishing speech (or erroring
  // out) — see the top of #askSkippy for what this suppresses and why.
  steelRainInFlight = false;
  // True only while Skippy's voice is actually audible — lets the wake word
  // "Skippy" cut him off the instant it's heard, even on an interim (not
  // yet finalized) recognition result, rather than waiting for the whole
  // barge-in phrase to finish being transcribed. Without headphones, the
  // mic also picks up Skippy's own voice from the speakers, so a fast,
  // simple wake word is more reliable than fully solving acoustic echo.
  isSpeaking = false;
  #economySpeakTimer = null;
  // Bumped by #stopSpeaking every time a new reply starts (or a barge-in
  // cuts one off). #playPremiumSegments captures the value at the start of
  // each segment's playback attempt and every one of its async callbacks
  // (oncanplaythrough, the 8s loadTimeout) checks it's still current before
  // acting — see #speechGen usage below for why this exists.
  #speechGen = 0;

  authClient = null;
  identity = null;
  // 'loading' | 'logged-out' | 'rejected' | 'ready'
  authState = 'loading';
  authError = '';
  principalText = '';
  sessionToken = null;
  backendActor = null;
  // In-memory mirror of the canister's rolling history for this session —
  // fetched once at login, kept in sync locally so /respond doesn't need an
  // extra canister round trip on every single message. This is the DISPLAY
  // copy — raw text, permanent, rendered on screen — never touched by the
  // Async Janitor. See contextHistory below for the copy that does change.
  history = [];
  // Async Janitor (2026-07-10): a separate mirror used ONLY as the `history`
  // payload sent to /respond, so the model has real context to work with.
  // Starts as a copy of `history` per turn, but once a turn's background
  // compression pass finishes, THIS copy's entry gets swapped to the dense
  // one-liner — the display copy above never changes. This is what stops a
  // rambling reply from teaching the model to keep rambling on later turns
  // in the same conversation, without ever rewriting what the user is
  // reading (important in mute/text mode, where the user is reading it live).
  contextHistory = [];
  // 'default' | 'professional' | 'tactical' — live "current vibe", in-memory
  // only, resets to default on logout/refresh rather than being persisted.
  operationalMode = 'default';
  profileName = '';
  profileVoiceId = '';
  // Pillar 19 (Self-Evolution & Metacognitive Matrix) — fetched fresh after
  // login and refreshed after every evolution event (Critic Loop or Course
  // Correction). Always a real EvolutionProfile object once login completes
  // (the canister returns documented defaults, never null).
  evolutionProfile = null;
  evolutionLog = [];
  // TEMPORARY debug aid for verifying Brain Switching (Phase 5.3) — which
  // brain/model actually answered the last message. Drop once confirmed.
  lastBrain = '';
  brainTiersTier = ''; // which tier's peer list is currently in brainTiers — see #askSkippy's data.brainDowngrade handling
  lastModel = '';
  onPaidTier = false;
  brainFamily = 'dolphin'; // 'dolphin' | 'other' — quip only fires on transition
  brainTiers = null;
  // Opt-out for the Critic Loop (Pillar 19) — checked (feed personality) by
  // default, read at the moment Archive/Delete is actually clicked (not
  // stored per-workspace, just a UI toggle for "this next close doesn't
  // count"). See #resolveCriticLoop for how this interacts with
  // Workspace.critic_loop_resolved.
  feedSkippyPersonality = true;
  showBrainGrid = false;
  // Which tier the AI Brain Cascade modal is currently displaying — set to
  // brainTiersTier when the modal opens, but independently switchable via
  // the tier buttons inside it (2026-07-18). Separate from brainTiersTier
  // itself, which tracks "which tier most recently actually answered" and
  // is used elsewhere (e.g. deciding where an escalation's Skip clicks
  // should land) — this only controls what the modal is showing right now.
  viewedBrainTier = '';
  // Live "Test this brain" results (2026-07-19) — keyed by `${tier}::${label}`,
  // value one of: 'testing' | { ok, latencyMs, error }. Cleared on modal close
  // isn't needed — stale results from an earlier tier view are harmless since
  // the key includes the tier, and a re-test just overwrites the entry.
  brainHealthResults = {};
  tierIndex = -1;
  showLeftDrawer = false;
  showRightDrawer = false;
  showFuelModal = false;
  // Toggles the "Save Song" dropdown (Download vs. Keep in Memory) — a
  // single button that opens a small menu instead of two separate floating
  // buttons, per user feedback 2026-07-13 ("that is why I was doing the
  // 'what' earlier" — two side-by-side buttons read as confusing/unrelated).
  showKaraokeSaveMenu = false;
  lastSpeakEndTime = 0; // timestamp when TTS last finished — used to discard
                        // recognition results that arrived during the cooldown window
  // Cooldown window in effect for the reply that just finished — set
  // alongside lastSpeakEndTime by #computeSpeakCooldownMs below. Starts at
  // the static base and is recomputed per-reply based on length. Only used
  // for the background speaker-recognition score gate now (see
  // #startSpeakerRecognition) — #handleFinalChunk uses content matching
  // instead, see lastSpokenText below.
  speakCooldownMs = 1200;
  // The text of Skippy's last reply — used by #isLikelySelfEcho to tell a
  // genuine new user utterance apart from the mic re-hearing his own words,
  // instead of blindly blocking all input for a fixed window after he stops
  // talking (that approach fixed self-hearing but broke natural
  // conversation continuation — a real user follow-up said immediately
  // after Skippy finishes got silently dropped too, confirmed live 2026-07-11).
  lastSpokenText = '';
  // What's actually playing RIGHT NOW, kept live (set as soon as audio/
  // utterance playback genuinely starts) so #stopSpeaking can copy it into
  // lastSpokenText/lastSpeakEndTime on a barge-in interruption — see
  // #stopSpeaking's comment for the gap this closes (2026-07-19).
  currentSpeakingText = '';
  // Timestamp until which recognition should stay paused after TTS ends —
  // see #muteRecognitionBriefly's comment for why. An absolute timestamp
  // rather than a flag so it self-expires: any onend firing for an
  // unrelated reason (Chrome's periodic restart, a fresh reply's own
  // barge-in stop) just sees a timestamp already in the past and restarts
  // immediately as before.
  _postTtsMuteUntil = 0;
  // Debounce/merge buffer for #handleFinalChunk — accumulates final chunks
  // that arrive in quick succession (Chrome ending/restarting recognition
  // mid-sentence) before dispatching as one utterance. See the dispatch
  // site's comment for why this exists.
  #pendingUtterance = '';
  #pendingUtteranceTimer = null;

  constructor() {
    if (SpeechRecognitionImpl) {
      this.#setUpRecognition();
    }
    // One persistent element, reused for every reply — see #unlockAudioPlayback.
    this.premiumAudioEl = new Audio();
    this.premiumAudioEl.crossOrigin = 'anonymous';
    // Web Audio gain graph for Dual-Voice routing (Pillar 18) — see
    // #ensureAudioGraph. audioContext/gainNode stay null until the first
    // real gesture-anchored #unlockAudioPlayback call sets them up.
    this.audioContext = null;
    this.gainNode = null;
    // The Wake Lock API auto-releases whenever the document goes hidden and
    // does NOT reacquire itself — if the tab is ever backgrounded mid-emergency
    // (a phone call, switching apps) and then comes back, re-request it rather
    // than silently leaving the phone free to sleep again.
    document.addEventListener('visibilitychange', () => {
      if (document.visibilityState === 'visible' && this.emergencyActive && this.ghostMode) {
        this.#requestWakeLock();
      }
    });
    this.#render();
    this.#initAuth();
  }

  #initAuth = async () => {
    // AuthClient.create() is async; isAuthenticated() is async too, but
    // getIdentity() (used below) is synchronous — @dfinity/auth-client's
    // sync/async split is the opposite of what you'd guess.
    this.authClient = await AuthClient.create();
    if (await this.authClient.isAuthenticated()) {
      await this.#completeLogin(this.authClient.getIdentity());
    } else {
      this.authState = 'logged-out';
      this.#render();
    }
  };

  #login = () => {
    this.authState = 'loading';
    this.authError = '';
    this.#render();
    // login() takes onSuccess/onError callbacks rather than resolving its
    // own returned promise with the result.
    this.authClient.login({
      identityProvider: IDENTITY_PROVIDER,
      onSuccess: () => this.#completeLogin(this.authClient.getIdentity()),
      onError: (err) => {
        console.error('[Skippy] sign-in failed:', err);
        this.authState = 'logged-out';
        this.authError = `Sign-in failed: ${err}`;
        this.#render();
      },
    });
  };

  #completeLogin = async (identity) => {
    this.identity = identity;
    this.principalText = identity.getPrincipal().toString();

    const agent = await HttpAgent.create({ identity });
    if (process.env.DFX_NETWORK !== 'ic') {
      // Local replica's self-signed root key — same dance as the generated
      // anonymous createActor() does for non-"ic" networks.
      await agent.fetchRootKey().catch((err) => {
        console.warn('[Skippy] fetchRootKey failed:', err);
      });
    }
    // Built directly via @dfinity/agent's own Actor.createActor (not the
    // generated declarations' createActor, which is hardwired to
    // @icp-sdk/core's Actor/HttpAgent) — idlFactory itself is plain,
    // framework-agnostic Candid IDL data, reusable across both families.
    this.backendActor = Actor.createActor(idlFactory, {
      agent,
      canisterId: BACKEND_CANISTER_ID,
    });

    try {
      const result = await this.backendActor.login();
      if ('Ok' in result) {
        this.sessionToken = result.Ok;
        this.authState = 'ready';
      } else {
        this.authState = 'rejected';
        this.authError = result.Err;
        console.warn('[Skippy] Not whitelisted. Your principal:', this.principalText);
        this.#render();
        return;
      }
    } catch (err) {
      // The canister traps (rather than returning Err) for a non-whitelisted
      // caller — see assert_whitelisted() in lib.rs.
      this.authState = 'rejected';
      this.authError = err.message;
      console.warn('[Skippy] Not whitelisted. Your principal:', this.principalText);
      this.#render();
      return;
    }

    // login() already succeeded above (authState is 'ready') — anything
    // that fails from here on is a separate app-level problem, not an auth
    // rejection. Confirmed live 2026-06-21: a decode bug in list_my_workspaces
    // (unrelated to the whitelist) was thrown here and the old single
    // try/catch mislabeled it as "not authorized," showing the correct,
    // working Principal on a misleading rejection screen.
    //
    // Workspaces + manuals are genuine prerequisites (the rest of the app
    // assumes an active workspace exists) and stay blocking. Everything
    // after them is independent of each other and of workspaces — found
    // 2026-07-18 that they used to share ONE try/catch with everything
    // above, so a single transient failure anywhere early in the sequence
    // (a network blip, a cold canister call right after a fresh deploy)
    // silently skipped every call after it, leaving contacts/evolutionProfile
    // etc. at their empty defaults — indistinguishable from real data loss
    // even though nothing on the backend had actually changed. Each one now
    // fails on its own, in parallel, without blanking its siblings.
    try {
      await this.#loadWorkspaces();
      await this.#refreshManualOptions();
    } catch (err) {
      console.error('[Skippy] post-login workspace/manual setup failed:', err);
      this.statusMessage = `Logged in, but failed to load workspace data: ${err.message}`;
      this.#render();
      return;
    }
    const results = await Promise.allSettled([
      this.backendActor.list_my_artifacts().then((r) => (this.savedArtifacts = r)),
      this.backendActor.list_my_contacts().then((r) => (this.contacts = r)),
      this.backendActor.list_my_roster_profiles().then((r) => (this.rosterProfiles = r)),
      this.backendActor.list_my_known_facts().then((r) => (this.knownFacts = r)),
      this.backendActor.list_all_emergencies().then((r) => (this.emergencyList = r)),
      this.backendActor.get_my_persona_profile().then((profileOpt) => {
        const profile = profileOpt[0];
        this.profileName = profile?.name?.[0] || '';
        this.profileVoiceId = profile?.voice_id?.[0] || '';
      }),
      this.backendActor.get_my_evolution_profile().then((r) => (this.evolutionProfile = r)),
      this.#deliverPendingCourierMessages().then(() => this.#startCourierPolling()),
      this.#refreshFuel(),
      // On-device speaker recognition never auto-starts on login — it only
      // ever runs during an active "Start Listening" session (wired in
      // #startListening/#stopListening below), same on/off window as the
      // main mic button. Just checks whether a voiceprint exists here so
      // the UI (Profile drawer, mic-button behavior) knows it's available.
      voiceIdAvailable()
        ? loadStoredVoiceprint().then((v) => (this.hasEnrolledVoice = Boolean(v)))
        : Promise.resolve(),
    ]);
    results.forEach((r, i) => {
      if (r.status === 'rejected') {
        console.error(`[Skippy] post-login setup: item ${i} failed independently:`, r.reason);
      }
    });
    this.#indexMemoriesInBackground(); // not awaited: recall catching up must never delay login
    this.#render();
  };

  // Pillar 15 — confirmed 2026-06-22: no confirmation step. The owner is
  // deliberately handing off the device right now and wants this to be a
  // single click/phrase, not a second "yes" to click through. `text` is only
  // passed by the voice/text trigger path below — it's what gives a spoken
  // confirmation, matching the existing Guardian-trigger pattern
  // (#standDownEmergency/#openComms/#goDark); a plain button click passes
  // nothing and just flips the state silently (the UI's own "🔒 Guest Mode
  // active" banner is confirmation enough for a manual tap).
  #enableGuestMode = (text) => {
    this.guestMode = true;
    this.guestUnlockError = '';
    localStorage.setItem('skippy_guest_mode', 'true');
    // The owner explicitly stepped away and locked things down — actively
    // trying to detect "is this the Commander" while Guest Mode is on
    // would be pointless (persona is already restricted regardless) and
    // needlessly keeps the mic open. Resumes automatically on unlock below.
    this.#stopSpeakerRecognitionFn();
    if (text !== undefined) {
      const reply = 'Guest Mode enabled. Brain and persona locked, destructive and admin actions hidden.';
      this.#recordTurn(text, reply);
      this.#speak(reply);
    }
    this.#render();
  };

  // On-device speaker recognition (open-source, no API key) — persona/tone
  // signal only, see voiceId.js. Strictly on-demand: only ever runs while
  // "Start Listening" is active (wired alongside #startListening/
  // #stopListening) or during enrollment's own self-contained mic session
  // — never on login, never idle. Guarded so repeated calls are safe no-ops
  // if already running/stopped.
  #startSpeakerRecognition = async () => {
    if (this.stopVoiceRecognition || this.guestMode) return;
    try {
      this.stopVoiceRecognition = await startRecognition((result) => {
        // Ignore scores while Skippy is speaking or within cooldown after TTS ends —
        // the mic picks up his own audio and he scores as Commander every time.
        if (this.isSpeaking || Date.now() - this.lastSpeakEndTime < this.speakCooldownMs) return;
        this.lastSpeakerScore = result;
        // A confident Commander voice match is strong evidence any active
        // Tactical Roster profile (Pillar 16) is stale — e.g. someone said
        // "it's Lisa" earlier and has since walked off, and now the
        // Commander himself is talking again. Silently snaps back to
        // addressing the real Commander, no announcement (this fires every
        // ~4s in the background, not on a deliberate user action — same
        // reasoning as why this loop never speaks anything itself).
        // Deliberately one-directional: voice recognition only ever
        // confirms "this is genuinely the Commander" (the one enrolled
        // voiceprint that exists) — it never sets a Roster profile to
        // someone else, since there's no enrolled voiceprint for Lisa or
        // anyone else to confidently match against. An "Unverified Guest"
        // reading is not evidence of any specific person's identity.
        this.#render();
      });
    } catch (err) {
      console.warn('[Skippy] speaker recognition failed to start:', err);
    }
  };

  #stopSpeakerRecognitionFn = async () => {
    if (!this.stopVoiceRecognition) return;
    const stop = this.stopVoiceRecognition;
    this.stopVoiceRecognition = null;
    await stop();
  };

  // Hidden setup function (Profile settings drawer, owner-only — never
  // shown during Guest Mode): records a few short clips and averages their
  // embeddings, then persists the result to IndexedDB. Pauses background
  // recognition first since both want exclusive mic access.
  #startVoiceEnrollment = async () => {
    if (this.guestMode || this.voiceEnrollmentActive) return;
    this.voiceEnrollmentActive = true;
    this.voiceEnrollmentPhase = 'recording';
    this.voiceEnrollmentProgress = 0;
    this.voiceEnrollmentError = '';
    this.#render();
    await this.#stopSpeakerRecognitionFn();
    try {
      await enrollVoice(({ phase, percent }) => {
        this.voiceEnrollmentPhase = phase;
        this.voiceEnrollmentProgress = percent;
        this.#render();
      });
      this.hasEnrolledVoice = true;
    } catch (err) {
      console.error('[Skippy] voice enrollment failed:', err);
      this.voiceEnrollmentError = err.message;
    } finally {
      this.voiceEnrollmentActive = false;
      this.voiceCalibrationModal = false;
      this.#render();
      // Only resume if a "Start Listening" session was already active
      // before enrollment paused it to claim exclusive mic access — a
      // fresh enrollment on its own should never leave the mic running
      // afterward.
      if (this.hasEnrolledVoice && this.state === 'listening') {
        this.#startSpeakerRecognition();
      }
    }
  };

  // Translates the latest live recognition score into the tag shape
  // server.js expects on /respond. There's inherent timing slack between a finalized
  // speech-to-text transcript and the parallel raw-audio recognition
  // stream — this reports whatever the most recent score happens to be,
  // not one synced exactly to the utterance boundary. Acceptable for a
  // tone signal; would not be for a real permission gate.
  #currentSpeakerTag = () => {
    if (!this.hasEnrolledVoice || !this.lastSpeakerScore) return null;
    return this.lastSpeakerScore.isCommander
      ? { label: 'Commander', score: this.lastSpeakerScore.score }
      : { label: 'Unverified Guest', score: this.lastSpeakerScore.score };
  };

  #deleteEnrolledVoice = async () => {
    await this.#stopSpeakerRecognitionFn();
    await deleteVoiceprint();
    this.hasEnrolledVoice = false;
    this.lastSpeakerScore = null;
    this.#render();
  };

  // text is only passed by the voice/text trigger path (gives a spoken
  // confirmation); a plain button click passes nothing and flips the state
  // silently, same asymmetry-of-confirmation precedent as #enableGuestMode.
  #setSuperBrainLock = (locked, text) => {
    this.superBrainLocked = locked;
    localStorage.setItem('skippy_super_brain_locked', String(locked));
    if (text !== undefined) {
      const reply = locked
        ? "Super Brain locked in, Commander. I'm staying on the Heavy Hitter engine until you say otherwise — Steel Rain still overrides for latency."
        : 'Super Brain unlocked. Back to normal one-shot brain switching.';
      this.#recordTurn(text, reply);
      this.#speak(reply);
    }
    this.#render();
  };

  // Toggles one peer in/out of the fall-forward rotation from the brain-grid modal —
  // "if a brain technically works but isn't running at its normal speed today, let me skip it."
  // UI-only, no voice trigger (the grid itself is already tap-to-open, this stays consistent).
  // Extended from everyday-only to Heavy Hitter too (2026-07-16) — `tier` picks which sticky
  // list/localStorage key to update; server.js reads both independently per tier already.
  #togglePeer = (tier, label) => {
    const field = tier === 'everyday' ? 'disabledEverydayPeers' : 'disabledHeavyHitterPeers';
    const storageKey = tier === 'everyday' ? 'skippy_disabled_everyday_peers' : 'skippy_disabled_heavy_hitter_peers';
    const isCurrentlyDisabled = this[field].includes(label);
    // 2026-07-18 — found live: nothing stopped disabling every peer in a
    // tier, which (for Everyday) forces escalation to Heavy Hitter for
    // every single message, and (for Heavy Hitter, which has no further
    // fallback by design) means a hard 502 error on every request. Refuse
    // to disable the last remaining enabled peer rather than let a tier go
    // fully dark by accident.
    const totalPeers = (tier === 'everyday' ? EVERYDAY_PEER_LABELS : HEAVY_HITTER_PEER_LABELS).length;
    if (!isCurrentlyDisabled && this[field].length >= totalPeers - 1) {
      this.statusMessage = `Can't disable every brain in the ${tier === 'everyday' ? 'Everyday' : 'Heavy Hitter'} tier — at least one has to stay active.`;
      this.#render();
      return;
    }
    this[field] = isCurrentlyDisabled
      ? this[field].filter((l) => l !== label)
      : [...this[field], label];
    localStorage.setItem(storageKey, JSON.stringify(this[field]));
    this.#render();
  };

  // Fires a real, tiny completion call at one specific peer via the new
  // /api/brain-health-check proxy route (2026-07-19) — confirms it's
  // reachable right now, not just configured. `fullLabel` is the display
  // label including the "(DeepInfra)"/"(OpenRouter)" suffix (what the modal
  // renders); server.js's peer lists key off the bare label, so it's
  // stripped before sending. Only proves the model was up at that instant —
  // not a guarantee it stays up a moment later under real load.
  #testBrain = async (tier, fullLabel) => {
    const label = fullLabel.replace(/\s*\((DeepInfra|OpenRouter)\)$/, '');
    const key = `${tier}::${fullLabel}`;
    this.brainHealthResults = { ...this.brainHealthResults, [key]: 'testing' };
    this.#render();
    try {
      const response = await fetch(`${PROXY_URL}/api/brain-health-check`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({ tier, label }),
      });
      const data = await response.json();
      this.brainHealthResults = { ...this.brainHealthResults, [key]: response.ok ? data : { ok: false, error: data.error || `HTTP ${response.status}` } };
    } catch (err) {
      this.brainHealthResults = { ...this.brainHealthResults, [key]: { ok: false, error: err.message } };
    }
    this.#render();
  };

  // Tests every peer currently shown for a tier, in parallel — "Test All".
  // Reuses #testBrain per-row so results render incrementally as each one
  // finishes rather than waiting for the slowest.
  #testAllBrains = (tier, fullLabels) => {
    fullLabels.forEach((label) => this.#testBrain(tier, label));
  };

  // Replies locally first (no waiting on the canister write) since the
  // sulky acknowledgment is the whole point of this being immediate — the
  // record_evolution_event call and refreshed weights land moments later.
  #applyCourseCorrection = async (text) => {
    const reply = COURSE_CORRECTION_REPLIES[Math.floor(Math.random() * COURSE_CORRECTION_REPLIES.length)];
    this.#recordTurn(text, reply);
    this.#render();
    this.#speak(reply);
    try {
      await this.backendActor.record_evolution_event(
        {
          snark_level_delta: -0.15,
          vendor_skepticism_delta: 0,
          technical_precision_delta: 0,
          proactive_interruption_delta: 0,
        },
        `Course-corrected after a direct reprimand: "${text}"`,
      );
      this.evolutionProfile = await this.backendActor.get_my_evolution_profile();
      this.#render();
    } catch (err) {
      console.error('[Skippy] course correction failed to persist:', err);
    }
  };

  // Fires a fresh, original 80s-hair-band-or-Nightwish-style song via the
  // dedicated /karaoke route (not /respond — none of the persona/RAG/
  // brevity machinery there applies to a one-off performance). A real
  // OpenRouter call (unlike the deterministic offer ack) since the whole
  // point is a different song each time.
  #performKaraoke = async (text, topic = null) => {
    if (this.karaokeInFlight) {
      console.warn('[Skippy] karaoke already in progress — ignoring duplicate trigger');
      return;
    }
    this.karaokeInFlight = true;
    // User's fix, confirmed live 2026-07-08 as the real root-cause fix for
    // the self-echo bug (the karaokeInFlight guard above only cleans up
    // AFTER a double-trigger already happened — this prevents it from
    // happening at all): stop listening entirely for the whole performance,
    // not just generation. There's no legitimate reason to be listening for
    // a new command while Skippy is singing — nothing else can be said to
    // him mid-song, and the mic picking up his own hype line / song audio is
    // exactly what caused "Skippy go" and "alright" to both fire separate,
    // colliding performances earlier tonight. Only resume if we were
    // actually listening to begin with (voice-triggered karaoke always
    // implies this, but stay defensive) — and only WE resume it, so an
    // explicit manual stop mid-song by the user isn't fought.
    const wasListening = this.state === 'listening';
    if (wasListening) this.#stopListening();
    const resumeListening = () => {
      if (wasListening) this.#startListening();
    };
    this.statusMessage = 'Skippy is warming up...';
    this.#render();
    try {
      // recentContext (2026-07-19): lets the server ground the song in what
      // was actually just discussed instead of free-associating from
      // nothing — see /karaoke's own comment for why this was added. Only
      // matters server-side when there's no explicit topic; sent either way
      // since it's cheap and the server already handles the precedence.
      const response = await fetch(`${PROXY_URL}/karaoke`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({
          topic,
          recentContext: this.history.slice(-6).map(({ role, content }) => ({ role, content })),
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Karaoke request failed.');
      this.statusMessage = '';
      this.#recordTurn(text, data.reply);
      // Cleared unconditionally so a stale link from a previous song can't
      // linger if this attempt had no audio (ACE-Step unavailable/failed).
      this.lastKaraokeAudio = data.audio || null;
      this.#render();
      // Experimental (2026-07-08): real AI-generated music from ACE-Step, if
      // the proxy managed to generate it — additive on top of the existing
      // TTS-based singing path, never a replacement for it. `data.audio` is
      // only present when the backend's best-effort ACE-Step call actually
      // succeeded; any failure there (including its own real ~1-minute
      // generation time) already fell through server-side, so `audio` is
      // simply absent here and this behaves exactly as it did before tonight.
      if (data.audio) {
        // Confirmed live 2026-07-08: jumping straight to the raw ACE-Step
        // audio silently skipped the spoken hype line entirely (it's plain
        // text in `data.reply`, never sent to ACE-Step, which only ever
        // sings the lyrics). Speak it first through the normal TTS path,
        // then chain into the real song once that finishes — same shape as
        // the existing multi-segment TTS flow, just handing off to a
        // different audio source for the second "segment."
        if (data.hypeLine) {
          this.#stopSpeaking();
          this.#playPremiumSegments(
            [{ text: data.hypeLine, voice: 'conversational' }],
            0,
            () => this.#playKaraokeAudio(data.audio, resumeListening),
          );
        } else {
          this.#playKaraokeAudio(data.audio, resumeListening);
        }
      } else {
        this.#speak(data.reply, resumeListening);
      }
    } catch (err) {
      console.error('[Skippy] karaoke failed:', err);
      this.statusMessage = `Couldn't get the song going: ${err.message}`;
      this.#render();
      resumeListening();
    } finally {
      // Cleared once generation is done (not once playback finishes) — a
      // second trigger while a song is already playing is a much smaller,
      // more tolerable edge case than the one this guard exists to prevent
      // (multiple concurrent /karaoke generations racing each other).
      this.karaokeInFlight = false;
    }
  };

  // Plays a real generated song (a data: URI from ACE-Step) through the same
  // premium <audio> element the TTS path uses, but as its own small, separate
  // path rather than folding into #playPremiumSegments — that function's
  // segment-splitting/fallback-to-Economy logic doesn't apply to a single,
  // already-complete audio file, and keeping this separate avoids risking
  // the #speechGen orphaned-timeout fix made earlier the same session.
  #playKaraokeAudio = (dataUri, onComplete = null) => {
    this.#stopSpeaking();
    const myGen = this.#speechGen;
    const audio = this.premiumAudioEl;
    if (this.gainNode) this.gainNode.gain.value = SINGING_VOICE_GAIN;
    audio.src = dataUri;
    audio.load();

    audio.onplaying = () => {
      if (myGen !== this.#speechGen) return;
      this.isSpeaking = true;
      this.#render();
    };
    audio.onended = () => {
      if (myGen !== this.#speechGen) return;
      this.isSpeaking = false;
      this.lastSpeakEndTime = Date.now();
      // A full generated song is always long — use the max cooldown outright
      // rather than needing a text length (this plays a data: URI, not TTS
      // text). See #computeSpeakCooldownMs for why length scales this at all.
      this.speakCooldownMs = App.#computeSpeakCooldownMs(Infinity);
      // No transcript to compare against (data: URI, not TTS text) —
      // #isLikelySelfEcho just won't match anything, the short flat gap
      // still covers the instant-overlap case.
      this.lastSpokenText = '';
      this.#render();
      this.#muteRecognitionBriefly();
      if (this._restartRecognitionAfterTTS && this.state !== 'idle' && !this.stopRequested && !this.recognitionActive) {
        this._restartRecognitionAfterTTS = false;
        setTimeout(() => this.#startRecognition(), App.#postTtsMuteMs);
      }
      if (onComplete) onComplete();
    };
    audio.onerror = () => {
      if (myGen !== this.#speechGen) return;
      console.warn('[Skippy] ACE-Step audio playback failed');
      this.isSpeaking = false;
      this.#render();
      if (onComplete) onComplete();
    };

    const doPlay = () => audio.play().catch((err) => {
      console.warn('[Skippy] ACE-Step audio autoplay rejected:', err.name, err.message);
      if (onComplete) onComplete();
    });
    if (this.audioContext && this.audioContext.state === 'suspended') {
      this.audioContext.resume().then(doPlay).catch(doPlay);
    } else {
      doPlay();
    }
  };

  // "Any way the song can be saved... and exported?" — plain browser file
  // download of the already-in-hand data: URI. Kept alongside (not replaced
  // by) #saveArtifact below, per Pillar 22's design: download and "save to
  // Skippy's memory" are two independent actions, not one or the other.
  #downloadKaraokeAudio = () => {
    if (!this.lastKaraokeAudio) return;
    const a = document.createElement('a');
    a.href = this.lastKaraokeAudio;
    a.download = `skippy-karaoke-${Date.now()}.mp3`;
    document.body.appendChild(a);
    a.click();
    a.remove();
  };

  // Pillar 22 (Generated Artifacts) — persists a blob to durable per-owner
  // canister storage so it survives beyond a one-off browser download and
  // can be deleted later, unlike everything above. `kind` is a free-form tag
  // this frontend defines and reads back (the backend never branches on it).
  //
  // Chunked (2026-07-13 follow-up): a single call can never carry more than
  // ~1.8MB (the IC's own ingress size limit), so this always goes through
  // start_artifact + one or more append_artifact_chunk calls in sequence,
  // even for something tiny — one chunk is just the degenerate case, not a
  // special path. Sequential (not parallel) on purpose: chunk order matters
  // for reassembly, and it keeps a failed upload's error unambiguous (which
  // chunk failed) rather than juggling concurrent in-flight calls.
  #saveArtifact = async (kind, bytes, mime, title, notes) => {
    if (bytes.length > MAX_ARTIFACT_TOTAL_SIZE) {
      this.statusMessage = `Too large to save (${(bytes.length / 1_000_000).toFixed(1)}MB, max 50MB).`;
      this.#render();
      return;
    }
    const totalChunks = Math.max(1, Math.ceil(bytes.length / MAX_ARTIFACT_CHUNK_SIZE));
    this.statusMessage = 'Saving to Skippy\'s memory...';
    this.#render();
    try {
      const artifactId = await this.backendActor.start_artifact(
        kind,
        mime ? [mime] : [],
        title ? [title] : [],
        notes ? [notes] : [],
      );
      for (let i = 0; i < totalChunks; i++) {
        const chunk = bytes.subarray(i * MAX_ARTIFACT_CHUNK_SIZE, (i + 1) * MAX_ARTIFACT_CHUNK_SIZE);
        if (totalChunks > 1) {
          this.statusMessage = `Saving to Skippy's memory... (${i + 1}/${totalChunks})`;
          this.#render();
        }
        await this.backendActor.append_artifact_chunk(artifactId, chunk);
      }
      this.statusMessage = 'Saved.';
      this.savedArtifacts = await this.backendActor.list_my_artifacts();
    } catch (err) {
      this.statusMessage = `Couldn't save: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  // Fetches one saved artifact's chunks in order and reassembles them into
  // one Uint8Array. Shared by #downloadSavedArtifact and #previewSavedArtifact
  // so both go through the exact same reassembly path. Falls back to the
  // legacy single-blob `data` field (via get_artifact) for anything saved
  // before the 2026-07-13 chunking follow-up. Throws on failure — callers
  // are responsible for the try/catch and status message.
  #fetchArtifactBytes = async (id, onProgress) => {
    const meta = await this.backendActor.get_artifact(id);
    const artifact = meta[0];
    if (!artifact) {
      throw new Error("Couldn't find that artifact — it may have already been deleted.");
    }
    const chunkCount = artifact.chunk_count?.[0] ?? 0;
    let bytes;
    if (chunkCount > 0) {
      const parts = [];
      for (let i = 0; i < chunkCount; i++) {
        if (chunkCount > 1 && onProgress) onProgress(i + 1, chunkCount);
        const chunkResult = await this.backendActor.get_artifact_chunk(id, i);
        const chunk = chunkResult[0];
        if (!chunk) throw new Error(`Missing chunk ${i} of ${chunkCount} — artifact may be corrupted.`);
        parts.push(new Uint8Array(chunk));
      }
      const totalLength = parts.reduce((sum, p) => sum + p.length, 0);
      bytes = new Uint8Array(totalLength);
      let offset = 0;
      for (const part of parts) {
        bytes.set(part, offset);
        offset += part.length;
      }
    } else {
      // Legacy single-blob artifact (saved before chunking existed).
      bytes = new Uint8Array(artifact.data);
    }
    return { artifact, bytes };
  };

  // Triggers a plain browser download — the save/keep side already put the
  // artifact in canister storage, this is just getting a local copy back out.
  #downloadSavedArtifact = async (id) => {
    try {
      const { artifact, bytes } = await this.#fetchArtifactBytes(id, (i, total) => {
        this.statusMessage = `Downloading... (${i}/${total})`;
        this.#render();
      });
      const mime = artifact.mime?.[0] || 'application/octet-stream';
      const blob = new Blob([bytes], { type: mime });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      const ext = mime === 'audio/mpeg' ? 'mp3' : mime.includes('wordprocessingml') ? 'docx' : 'md';
      const slug = (artifact.title?.[0] || artifact.kind).toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      a.download = `${slug || 'skippy-artifact'}.${ext}`;
      a.click();
      URL.revokeObjectURL(url);
      this.statusMessage = 'Downloaded.';
    } catch (err) {
      this.statusMessage = `Couldn't download: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  // Pillar 12 retrieval, added 2026-07-27. Chunks are fetched lazily, only
  // on first expand of a given emergency, and cached in emergencyAudioChunks
  // for the rest of the session — re-expanding the same emergency doesn't
  // re-fetch. Sorted by created_at so playback/download order matches
  // recording order regardless of whatever order the canister returns them in.
  #clearEmergencyAudioUrls = () => {
    for (const chunk of this.emergencyAudioChunks) {
      if (chunk.url) URL.revokeObjectURL(chunk.url);
    }
  };

  #toggleEmergencyExpand = async (id) => {
    if (this.expandedEmergencyId === id) {
      this.#clearEmergencyAudioUrls();
      this.expandedEmergencyId = null;
      this.emergencyAudioChunks = [];
      this.#render();
      return;
    }
    this.#clearEmergencyAudioUrls();
    this.expandedEmergencyId = id;
    this.emergencyAudioChunks = [];
    this.emergencyAudioLoading = true;
    this.#render();
    try {
      const chunks = await this.backendActor.list_emergency_audio_chunks(id);
      const sorted = [...chunks].sort((a, b) => Number(a.created_at - b.created_at));
      this.emergencyAudioChunks = sorted.map((chunk) => {
        const bytes = chunk.data instanceof Uint8Array ? chunk.data : new Uint8Array(chunk.data);
        return { ...chunk, url: URL.createObjectURL(new Blob([bytes], { type: 'audio/webm' })) };
      });
    } catch (err) {
      this.statusMessage = `Couldn't load emergency audio: ${extractCanisterTrapMessage(err)}`;
    }
    this.emergencyAudioLoading = false;
    this.#render();
  };

  // Each chunk downloads as its own numbered .webm file rather than one
  // combined file — chunks are independently complete recordings (see the
  // 2026-07-27 archival fix), not guaranteed to concatenate into one valid
  // playable file even now that each one is individually sound. Reuses the
  // object URL already created in #toggleEmergencyExpand rather than
  // rebuilding the Blob.
  #downloadEmergencyChunk = (emergencyId, chunk, index) => {
    const a = document.createElement('a');
    a.href = chunk.url;
    a.download = `emergency-${emergencyId}-segment-${String(index + 1).padStart(3, '0')}.webm`;
    a.click();
  };

  // 2026-07-27 — the one deliberate exception to "emergency audio is never
  // deletable," scoped to test/practice triggers only. Real emergencies
  // never expose a working delete button at all (see the render logic),
  // and the backend independently rejects delete_emergency for anything
  // not explicitly marked a test, so this can't be bypassed by a frontend bug.
  #toggleEmergencyTestFlag = async (ev) => {
    const nowTest = !(ev.is_test?.[0] === true);
    try {
      await this.backendActor.mark_emergency_test(ev.id, nowTest);
      this.emergencyList = this.emergencyList.map((e) =>
        e.id === ev.id ? { ...e, is_test: [nowTest] } : e,
      );
    } catch (err) {
      this.statusMessage = `Couldn't update: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  #deleteEmergency = async (ev) => {
    if (
      !window.confirm(
        'Permanently delete this test emergency and all its recorded audio? This cannot be undone.',
      )
    ) {
      return;
    }
    try {
      await this.backendActor.delete_emergency(ev.id);
      this.emergencyList = this.emergencyList.filter((e) => e.id !== ev.id);
      if (this.expandedEmergencyId === ev.id) {
        this.#clearEmergencyAudioUrls();
        this.expandedEmergencyId = null;
        this.emergencyAudioChunks = [];
      }
      this.statusMessage = 'Test emergency deleted.';
    } catch (err) {
      this.statusMessage = `Couldn't delete: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  // In-app preview (2026-07-14) — no round-trip through the Downloads folder
  // just to check whether a saved item is the right one. Only audio and
  // plain-text/markdown are previewable inline; Word docs (project briefs)
  // are a binary zip format that would need a new parsing dependency to
  // render, so they stay download-only rather than reaching for one just
  // for this. Clicking an already-open item's Preview button closes it.
  #previewSavedArtifact = async (id) => {
    if (this.previewArtifact?.id === id) {
      if (this.previewArtifact.url) URL.revokeObjectURL(this.previewArtifact.url);
      this.previewArtifact = null;
      this.#render();
      return;
    }
    try {
      const { artifact, bytes } = await this.#fetchArtifactBytes(id, (i, total) => {
        this.statusMessage = `Loading preview... (${i}/${total})`;
        this.#render();
      });
      const mime = artifact.mime?.[0] || '';
      if (this.previewArtifact?.url) URL.revokeObjectURL(this.previewArtifact.url);
      if (mime.startsWith('audio/')) {
        const url = URL.createObjectURL(new Blob([bytes], { type: mime }));
        this.previewArtifact = { id, kind: 'audio', url };
        // Preview now takes over the center column (like the Neo Skin manual
        // browser) — on mobile the left drawer sits on top of it, so it has
        // to close for the preview to actually be visible. Mirrors
        // #refreshSections closing showRightDrawer for the same reason.
        this.showLeftDrawer = false;
      } else if (mime.startsWith('text/')) {
        this.previewArtifact = { id, kind: 'text', content: new TextDecoder().decode(bytes) };
        this.showLeftDrawer = false;
      } else {
        this.statusMessage = "Preview isn't available for this file type — download it to view.";
        this.previewArtifact = null;
      }
    } catch (err) {
      this.statusMessage = `Couldn't load preview: ${extractCanisterTrapMessage(err)}`;
      this.previewArtifact = null;
    }
    this.#render();
  };

  #deleteSavedArtifact = async (id) => {
    try {
      await this.backendActor.delete_artifact(id);
      this.savedArtifacts = this.savedArtifacts.filter((a) => a.id !== id);
      if (this.previewArtifact?.id === id) {
        if (this.previewArtifact.url) URL.revokeObjectURL(this.previewArtifact.url);
        this.previewArtifact = null;
      }
    } catch (err) {
      this.statusMessage = `Couldn't delete: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  // 2026-07-14 — user's own ask: "I should be able to add meta data to the
  // file that is saved so I can quickly look at it and find the file I
  // want." A plain browser prompt() at save time, shared by all three save
  // call sites below, rather than a dedicated input field — matches the
  // one-off nature of the request without adding new UI chrome. Returns
  // null on cancel or an empty note (nothing gets stored either way).
  #promptForArtifactNote = () => {
    const raw = window.prompt("Add a note to help find this later (optional):", '');
    const trimmed = raw?.trim();
    return trimmed || null;
  };

  #saveKaraokeToMemory = () => {
    if (!this.lastKaraokeAudio) return;
    // 2026-07-13: no longer size-limited to one call's worth — #saveArtifact
    // chunks automatically, so even a full-length song saves fine now.
    this.#saveArtifact(
      'karaoke',
      dataUriToBytes(this.lastKaraokeAudio),
      'audio/mpeg',
      `Karaoke — ${new Date().toLocaleString()}`,
      this.#promptForArtifactNote(),
    );
  };

  // 2026-07-18 — user's own ask: code Skippy generates was copy/paste-only,
  // no way to keep it around. Same #saveArtifact path as karaoke/exports/
  // briefs, just a new 'kind' tag ('code') — the backend never branches on
  // kind at all, so this needed zero backend changes. text/plain regardless
  // of the fenced language (no per-language MIME table exists or is worth
  // building for this), and the language (if the model tagged the fence
  // with one) goes in the auto-title so it's visible in the Memory list
  // without opening the preview.
  #saveCodeToMemory = (code, lang) => {
    this.#saveArtifact(
      'code',
      new TextEncoder().encode(code),
      'text/plain',
      `Code${lang ? ` (${lang})` : ''} — ${new Date().toLocaleString()}`,
      this.#promptForArtifactNote(),
    );
  };

  // The cached session identity in `this.identity`/`this.backendActor` is
  // still the owner's the whole time Guest Mode is active — a guest holding
  // the unlocked device already has full access to that in-memory session,
  // so simply re-checking it proves nothing. The actual gate is forcing a
  // *fresh* WebAuthn ceremony here (a new authClient.login() call), which a
  // guest can't pass without the owner's real passkey/biometric/security
  // key, regardless of what's cached in the page. The canister whitelist
  // check on top of that closes the other gap: without it, a guest with
  // their own unrelated Internet Identity anchor could pass *a* WebAuthn
  // ceremony (their own) and we'd have no way to tell that apart from the
  // owner's — assert_whitelisted() ensures it's specifically one of the two
  // authorized Principals, not just "any successfully authenticated identity."
  #unlockGuestMode = () => {
    this.guestUnlockError = '';
    this.authClient.login({
      identityProvider: IDENTITY_PROVIDER,
      onSuccess: async () => {
        try {
          const freshIdentity = this.authClient.getIdentity();
          const agent = await HttpAgent.create({ identity: freshIdentity });
          if (process.env.DFX_NETWORK !== 'ic') {
            await agent.fetchRootKey().catch(() => {});
          }
          const verifyActor = Actor.createActor(idlFactory, { agent, canisterId: BACKEND_CANISTER_ID });
          await verifyActor.verify_unlock();
          this.guestMode = false;
          localStorage.removeItem('skippy_guest_mode');
        } catch (err) {
          // Deliberately generic — per Pillar 15, a failed check shouldn't
          // hand a guest a working oracle for probing the whitelist by
          // revealing the canister's actual rejection detail.
          console.error('[Skippy] guest unlock verification failed:', err);
          this.guestUnlockError = 'Unlock failed.';
        }
        this.#render();
      },
      onError: () => {
        this.guestUnlockError = 'Unlock failed.';
        this.#render();
      },
    });
  };

  #saveRosterProfile = async (e) => {
    e.preventDefault();
    const form = e.target;
    const name = form.elements.rosterName.value.trim();
    const triggerPhrase = form.elements.rosterTrigger.value.trim().toLowerCase();
    const role = form.elements.rosterRole.value.trim();
    const notes = form.elements.rosterNotes.value.trim();
    if (!name || !triggerPhrase) return;
    const roleArg = role ? [role] : [];
    const notesArg = notes ? [notes] : [];
    try {
      if (this.editingRosterId !== null) {
        await this.backendActor.update_roster_profile(this.editingRosterId, name, triggerPhrase, roleArg, notesArg);
        if (this.activeRosterProfile?.id === this.editingRosterId) {
          // Same shape list_my_roster_profiles() returns — trigger_phrase +
          // opt-wrapped role/notes — not the old plain-string localStorage shape.
          this.activeRosterProfile = {
            ...this.activeRosterProfile,
            name,
            trigger_phrase: triggerPhrase,
            role: roleArg,
            notes: notesArg,
          };
        }
        this.editingRosterId = null;
      } else {
        await this.backendActor.add_roster_profile(name, triggerPhrase, roleArg, notesArg);
      }
      this.rosterProfiles = await this.backendActor.list_my_roster_profiles();
      form.reset();
    } catch (err) {
      this.statusMessage = `Couldn't save roster profile: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  #editRosterProfile = (id) => {
    this.editingRosterId = id;
    this.#render();
  };

  #cancelEditRoster = () => {
    this.editingRosterId = null;
    this.#render();
  };

  #deleteRosterProfile = async (id) => {
    try {
      await this.backendActor.delete_roster_profile(id);
      this.rosterProfiles = this.rosterProfiles.filter((p) => p.id !== id);
      if (this.activeRosterProfile?.id === id) {
        this.activeRosterProfile = null;
      }
      if (this.editingRosterId === id) {
        this.editingRosterId = null;
      }
    } catch (err) {
      this.statusMessage = `Couldn't delete roster profile: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  #clearActiveRosterProfile = () => {
    this.activeRosterProfile = null;
    this.#render();
  };

  // Pillar 25 (What Skippy Knows) — manual entry through this panel, same
  // full-replace-on-edit convention as #saveRosterProfile. `followUpDate`
  // input is a plain <input type="date">; converted to a nanosecond
  // timestamp at that date's local midnight, or omitted entirely.
  #saveKnownFact = async (e) => {
    e.preventDefault();
    const form = e.target;
    const fact = form.elements.factText.value.trim();
    const category = form.elements.factCategory.value;
    const followUpDate = form.elements.factFollowUp.value;
    if (!fact) return;
    const categoryArg = category ? [category] : [];
    const followUpArg = followUpDate ? [BigInt(new Date(followUpDate).getTime()) * 1_000_000n] : [];
    try {
      if (this.editingKnownFactId !== null) {
        await this.backendActor.update_known_fact(this.editingKnownFactId, fact, categoryArg, followUpArg);
        this.editingKnownFactId = null;
      } else {
        await this.backendActor.add_known_fact(fact, categoryArg, followUpArg);
      }
      this.knownFacts = await this.backendActor.list_my_known_facts();
      form.reset();
    } catch (err) {
      this.statusMessage = `Couldn't save fact: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  #editKnownFact = (id) => {
    this.editingKnownFactId = id;
    this.#render();
  };

  #cancelEditKnownFact = () => {
    this.editingKnownFactId = null;
    this.#render();
  };

  #deleteKnownFact = async (id) => {
    try {
      await this.backendActor.delete_known_fact(id);
      this.knownFacts = this.knownFacts.filter((f) => f.id !== id);
      if (this.editingKnownFactId === id) {
        this.editingKnownFactId = null;
      }
    } catch (err) {
      this.statusMessage = `Couldn't delete fact: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  // Fire-and-forget, called from #recordTurn every FACT_EXTRACTION_INTERVAL
  // turns — a much lighter cadence than the Async Janitor's every-turn
  // compression, since this is a deliberate look for new standing facts, not
  // per-turn housekeeping. Sends the last few exchanges plus the current
  // known-facts list (for dedup) to the proxy's tight-whitelist extractor,
  // then persists any genuinely new facts via the same add_known_fact call a
  // manual entry uses. A failure here is silent — never blocks or interrupts
  // the actual conversation.
  #extractFactsInBackground = async () => {
    const recentSlice = this.contextHistory.slice(-8).map(({ role, content }) => ({ role, content }));
    if (recentSlice.length === 0) return;
    try {
      const response = await fetch(`${PROXY_URL}/extract-facts`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({
          history: recentSlice,
          knownFacts: this.knownFacts.map((f) => f.fact),
        }),
      });
      if (!response.ok) return;
      const { facts } = await response.json();
      if (!Array.isArray(facts) || facts.length === 0) return;
      for (const f of facts) {
        const categoryArg = f.category ? [f.category] : [];
        const followUpArg =
          typeof f.followUpDays === 'number' && f.followUpDays > 0
            ? [BigInt(Date.now() + f.followUpDays * 86_400_000) * 1_000_000n]
            : [];
        await this.backendActor.add_known_fact(f.fact, categoryArg, followUpArg);
      }
      this.knownFacts = await this.backendActor.list_my_known_facts();
      this.#render();
    } catch (err) {
      console.error('[Skippy] fact extraction failed:', err);
    }
  };

  // Pillar 23 (Contacts) — real canister data, unlike Roster above, so every
  // mutation round-trips through the backend and refreshes from its
  // response rather than optimistically editing a local array. Email
  // addresses are only ever entered here, via this typed form — never
  // dictated by voice (see the Contact struct's own doc comment for why).
  #saveContact = async (e) => {
    e.preventDefault();
    const form = e.target;
    const name = form.elements.contactName.value.trim();
    const email = form.elements.contactEmail.value.trim();
    const relationship = form.elements.contactRelationship.value.trim();
    const company = form.elements.contactCompany.value.trim();
    const keywords = form.elements.contactKeywords.value
      .split(',')
      .map((k) => k.trim())
      .filter(Boolean);
    const shared = form.elements.contactShared.checked;
    if (!name || !email) return;
    const relationshipArg = relationship ? [relationship] : [];
    const companyArg = company ? [company] : [];
    const keywordsArg = keywords.length ? [keywords] : [];
    try {
      if (this.editingContactId !== null) {
        await this.backendActor.update_contact(
          this.editingContactId, name, email, relationshipArg, companyArg, keywordsArg, shared,
        );
        this.editingContactId = null;
      } else {
        await this.backendActor.add_contact(name, email, relationshipArg, companyArg, keywordsArg, shared);
      }
      this.contacts = await this.backendActor.list_my_contacts();
      form.reset();
      this.statusMessage = 'Contact saved.';
    } catch (err) {
      this.statusMessage = `Couldn't save contact: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  #editContact = (id) => {
    this.editingContactId = id;
    this.#render();
  };

  #cancelEditContact = () => {
    this.editingContactId = null;
    this.#render();
  };

  #deleteContact = async (id) => {
    try {
      await this.backendActor.delete_contact(id);
      this.contacts = this.contacts.filter((c) => c.id !== id);
      if (this.editingContactId === id) this.editingContactId = null;
    } catch (err) {
      this.statusMessage = `Couldn't delete contact: ${extractCanisterTrapMessage(err)}`;
    }
    this.#render();
  };

  // Pillar 23 phase 2 — thin wrapper around POST /compose-email, shared by
  // both the initial-dictation and the revision branches of the compose
  // session below. Throws on any failure; callers decide what to keep armed.
  #requestEmailDraft = async (payload) => {
    const res = await fetch(`${PROXY_URL}/compose-email`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
      body: JSON.stringify(payload),
    });
    if (!res.ok) {
      const detail = await res.json().catch(() => ({}));
      throw new Error(detail.error || `compose-email failed: ${res.status}`);
    }
    return res.json();
  };

  // Pillar 23 phase 2 — shared by both entry points that resolve a spoken
  // recipient description to 0/1/many contacts (the inline "email the X"
  // trigger and the follow-up answer to "who's the email to?"): arms
  // whichever pending state fits and speaks the matching ack.
  #resolveEmailRecipient = (query, text) => {
    const matches = findMatchingContacts(this.contacts, query);
    let ack;
    if (matches.length === 0) {
      // Consistent with the anti-hallucination rule server-side — an
      // honest "I don't have that" rather than guessing an address.
      ack =
        `No contact matches "${query}" in your list, Commander — add one in the ` +
        'Contacts panel, or just tell me the address directly.';
    } else if (matches.length === 1) {
      this.pendingEmailContact = matches[0];
      ack = `Got it — ${matches[0].name} at ${matches[0].email}. What would you like the email to say?`;
    } else {
      this.pendingContactDisambiguation = { query, candidates: matches };
      const names = matches
        .map((c) => (c.company?.[0] ? `${c.name} (${c.company[0]})` : c.name))
        .join(', or ');
      ack = `I've got ${matches.length} matches for "${query}": ${names}. Which one?`;
    }
    this.#recordTurn(text, ack);
    this.#render();
    this.#speak(ack);
  };

  // Fallback for when the send-confirmation branch's own window.open() got
  // popup-blocked (voice isn't a trusted gesture) — this one IS a real
  // click, which browsers do allow to open a new tab.
  #openPendingGmailLink = () => {
    if (!this.pendingGmailLink) return;
    window.open(this.pendingGmailLink.url, '_blank', 'noopener');
    this.pendingGmailLink = null;
    this.#render();
  };

  #logout = async () => {
    this.#stopCourierPolling();
    await this.authClient.logout();
    this.identity = null;
    this.principalText = '';
    this.sessionToken = null;
    this.backendActor = null;
    this.history = [];
    this.contextHistory = [];
    this.workspaces = [];
    this.activeWorkspaceId = null;
    this.pendingWebSearchQuery = null;
    this.pendingWorkspaceCreate = false;
    this.pendingRosterStep = null;
    this.pendingRosterName = null;
    this.operationalMode = 'default';
    this.profileName = '';
    this.brainFamily = 'dolphin';
    this.profileVoiceId = '';
    this.authState = 'logged-out';
    this.showLeftDrawer = false;
    this.showRightDrawer = false;
    this.superBrainLocked = false;
    localStorage.removeItem('skippy_super_brain_locked');
    this.#render();
  };

  #saveProfile = async (e) => {
    e.preventDefault();
    const form = e.target;
    const name = form.elements.profileName.value.trim();
    const voiceId = form.elements.profileVoiceId.value.trim();
    await this.backendActor.set_persona_profile(name, voiceId);
    this.profileName = name;
    this.profileVoiceId = voiceId;
    this.statusMessage = 'Profile saved.';
    this.#render();
  };

  // Typed alternative to voice — same #askSkippy pipeline (mode/brain
  // detection, barge-in, history) as a spoken utterance, for meetings or
  // anywhere talking to a screen out loud isn't an option. Reads the value
  // directly from the form on submit (same pattern as #saveProfile) rather
  // than tracking it reactively on every keystroke — a controlled input
  // re-rendering on every keystroke fights with the mic's own re-renders
  // firing on every interim speech result while listening is active, and
  // the two competing renders can reset the input's cursor/focus mid-type.
  #sendTextMessage = (e) => {
    e.preventDefault();
    const form = e.target;
    const text = form.elements.textInput.value.trim();
    if (!text && !this.pendingImage) return;
    form.elements.textInput.value = '';

    if (this.manualNoteMode) {
      // A staged photo has nothing to do with a silent text note — notes
      // never touch the LLM/vision pipeline at all — so an empty note is
      // still a no-op here even with an image attached.
      if (!text) return;
      // Stays in note mode after saving (not a one-shot) — a meeting can
      // produce several quick notes in a row, and re-toggling between each
      // one would defeat the point of having a quiet mode at all.
      this.#persistNote(text);
      return;
    }

    // Mirrors #handleFinalChunk's note-trigger check (voice path) — typed
    // input arrives complete in one shot, so there's no need for the voice
    // flow's incremental dictate-then-"Stop & Save" buffer: just strip the
    // trigger phrase and save whatever's left directly.
    const lowerText = text.toLowerCase();
    const matchedPhrase = TRIGGER_PHRASES.find((phrase) => lowerText.includes(phrase));
    if (matchedPhrase) {
      const matchIndex = lowerText.indexOf(matchedPhrase);
      const remainder = text
        .slice(matchIndex + matchedPhrase.length)
        .replace(/^[:,.\s]+/, '')
        .trim();
      if (remainder) {
        this.#persistNote(remainder).then(() => this.#askSkippy(remainder));
      }
      return;
    }

    // Empty caption + a staged photo is a valid send ("what is this?" is the
    // obvious implied question) — #askSkippy itself has no empty-text guard
    // of its own, so supply the fallback here rather than there.
    this.#askSkippy(text || 'What is this?');
  };

  // A <textarea> doesn't auto-submit its form on Enter the way the old
  // single-line <input> did — restore that (Shift+Enter still inserts a
  // newline, same convention as Slack/Discord) now that the box is multi-line.
  #handleTextareaKeydown = (e) => {
    if (e.key === 'Enter' && !e.shiftKey) {
      e.preventDefault();
      e.target.form.requestSubmit();
    }
  };

  #clearHistory = async () => {
    if (!window.confirm('Erase your entire conversation history with Skippy? This cannot be undone.')) {
      return;
    }
    await this.backendActor.purge_history(this.activeWorkspaceId);
    this.history = [];
    this.contextHistory = [];
    this.statusMessage = 'History cleared.';
    this.#render();
  };

  // Markdown, not JSON — this is meant to be read by a human after the
  // workspace is gone (Pillar 10), not re-imported into Skippy. Message
  // timestamps are a bigint (nanoseconds) when they came from the canister's
  // get_history, but a plain ms Number for anything appended locally this
  // session (#recordTurn) before the next login round-trips it — handle both.
  // Shared by #exportWorkspace (download) and #saveWorkspaceExportToMemory
  // (Pillar 22 save) — building this is cheap/synchronous (no network call,
  // unlike the Project Brief below), so both actions just rebuild it fresh
  // rather than caching.
  #buildWorkspaceExportText = () => {
    const workspace = this.workspaces.find((w) => w.id === this.activeWorkspaceId);
    const title = workspace?.name || 'Skippy Conversation';
    const toDate = (ts) =>
      typeof ts === 'bigint' ? new Date(Number(ts / 1_000_000n)) : new Date(Number(ts));

    const lines = [`# ${title}`, ''];
    for (const { role, content, timestamp } of this.history) {
      const who = role === 'user' ? 'You' : 'Skippy';
      lines.push(`**${who}** (${toDate(timestamp).toISOString()}):`, '', content, '');
    }
    return { title, text: lines.join('\n') };
  };

  #saveWorkspaceExportToMemory = () => {
    const { title, text } = this.#buildWorkspaceExportText();
    this.#saveArtifact(
      'workspace_export',
      new TextEncoder().encode(text),
      'text/markdown',
      title,
      this.#promptForArtifactNote(),
    );
  };

  #exportWorkspace = () => {
    const { title, text } = this.#buildWorkspaceExportText();
    const blob = new Blob([text], { type: 'text/markdown' });
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a');
    link.href = url;
    const slug = title.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
    link.download = `${slug || 'skippy-workspace'}-${new Date().toISOString()}.md`;
    link.click();
    URL.revokeObjectURL(url);
  };

  // Loads (or, on first-ever login, creates) the caller's workspaces and
  // settles on one Active workspace to actually display/chat in. Shared by
  // login and by delete (since deleting the last active workspace needs the
  // exact same "make sure something Active exists" fallback).
  // Confirmed live 2026-06-21: replaces the old hardcoded MMUCC_V6/ANSI_D16
  // placeholders with whatever manuals actually have content, fetched fresh
  // from the canister. NOTES_MANUAL is always kept available regardless,
  // since it's the built-in notes feature, not an uploaded manual.
  #refreshManualOptions = async () => {
    const realNames = await this.backendActor.list_manual_names();
    const merged = new Set([NOTES_MANUAL, ...realNames]);
    this.manualOptions = [...merged].sort((a, b) =>
      a.localeCompare(b, undefined, { sensitivity: 'base' }),
    );
    if (!this.manualOptions.includes(this.selectedManual)) {
      this.selectedManual = this.manualOptions[0];
    }
    const categoryPairs = await this.backendActor.manual_category_map();
    this.manualCategories = new Map(
      categoryPairs.filter(([, category]) => category).map(([name, category]) => [name, category]),
    );
  };

  #handleManualFilterInput = (e) => {
    this.manualFilterText = e.target.value;
    this.#render();
  };

  #handleManualCategoryFilter = (e) => {
    this.manualCategoryFilter = e.target.value;
    this.#render();
  };

  #loadWorkspaces = async () => {
    this.workspaces = await this.backendActor.list_my_workspaces();
    let active = this.workspaces.find((w) => 'Active' in w.status);
    if (!active) {
      const id = await this.backendActor.create_workspace('Default');
      this.workspaces = await this.backendActor.list_my_workspaces();
      active = this.workspaces.find((w) => w.id === id);
    }
    await this.#switchWorkspace(active.id);
  };

  #switchWorkspace = async (id) => {
    this.activeWorkspaceId = id;
    this.pendingWebSearchQuery = null;
    // get_history's `compressed` field is `opt bool` — Candid decodes that as
    // `[]`/`[true]` in JS, not a plain boolean. Unwrap it here so a turn the
    // Async Janitor compressed in a *previous* session is still correctly
    // flagged after reload — without this, it comes back indistinguishable
    // from a real reply and both gets rendered on screen and fed to the LLM
    // as literal in-character dialogue (the exact bug this field was added
    // to fix; see overwrite_turn_content in lib.rs).
    const raw = await this.backendActor.get_history(id);
    this.history = raw.map((m) => ({
      ...m,
      compressed:
        m.compressed?.[0] === true ||
        (m.role === 'assistant' && LEGACY_COMPRESSED_SHORTHAND_PATTERN.test(m.content)),
    }));
    // Async Janitor: context copy starts as a mirror of display history (which
    // may already carry compressed entries from a prior session's background
    // passes) — the two only diverge going forward, once new turns land and
    // get compressed in place in this copy alone. See #recordTurn.
    this.contextHistory = this.history.map((m) => ({ ...m }));
    this.#render();
  };

  #handleWorkspaceChange = (e) => {
    this.#switchWorkspace(BigInt(e.target.value));
  };

  #createWorkspace = async () => {
    const name = window.prompt('New workspace name:');
    if (!name || !name.trim()) return;
    const id = await this.backendActor.create_workspace(name.trim());
    this.workspaces = await this.backendActor.list_my_workspaces();
    await this.#switchWorkspace(id);
  };

  // "Save to Skippy's memory": closes the conversation but keeps all of it, searchable by recall.
  #archiveActiveWorkspace = async () => {
    // Captured before switching away — #loadWorkspaces below overwrites
    // this.history with the next active workspace's, so the Critic Loop
    // (Pillar 19) needs its own copy of what's actually closing.
    const closingHistory = this.history;
    const workspaceId = this.activeWorkspaceId;
    await this.backendActor.archive_workspace(workspaceId);
    await this.#loadWorkspaces(); // opens a fresh workspace if that was the last active one
    this.#resolveCriticLoop(workspaceId, closingHistory);
    this.#indexMemoriesInBackground();
  };

  // Shared by archive AND delete (2026-07-19) — both are real "this
  // conversation is genuinely closed" moments (confirmed live: the user's
  // actual habit is deleting a finished session directly, not archiving
  // first, which previously meant that data silently never reached the
  // Critic Loop at all). Workspace.critic_loop_resolved guards against the
  // one real double-processing path this creates: archive (resolves it) ->
  // restore -> delete (would otherwise resolve it AGAIN on identical
  // history) — whichever action happens first wins, the second is a no-op.
  // Fire-and-forget throughout: a failed/skipped self-critique is a missed
  // reflection, never something that should block or error the actual
  // archive/delete the user asked for.
  #resolveCriticLoop = async (workspaceId, closingHistory) => {
    const workspace = this.workspaces.find((w) => w.id === workspaceId);
    if (workspace?.critic_loop_resolved?.[0]) return; // already resolved via the other path
    try {
      await this.backendActor.mark_critic_loop_resolved(workspaceId);
    } catch (err) {
      console.error('[Skippy] mark_critic_loop_resolved failed:', err);
    }
    if (this.feedSkippyPersonality) {
      // Pillar 24 (Long-Term Memory), 2026-07-20: closingHistory alone is
      // only the live 40-message window — a long working session that blew
      // past that window has everything earlier permanently trimmed off of
      // it (see append_turn in lib.rs). Prepend whatever survived to
      // LONG_TERM_LOG so the Critic Loop isn't blind to a session's earlier
      // portion just because it ran long. Must be called before
      // delete_workspace removes the workspace record — both call sites
      // already await this whole method ahead of that (see
      // #deleteActiveWorkspaceForever).
      let fullHistory = closingHistory;
      try {
        const longTermEntries = await this.backendActor.get_long_term_log(workspaceId);
        fullHistory = [...longTermEntries.map(({ role, content }) => ({ role, content })), ...closingHistory];
      } catch (err) {
        console.error('[Skippy] get_long_term_log failed, falling back to the live window only:', err);
      }
      this.#runCriticLoop(fullHistory);
    }
  };

  // Long-term recall: embeds archived exchanges that have no index yet, in small batches. Runs
  // after login and every few turns. Interrupted or failed batches are simply picked up next time.
  #indexingMemories = false;
  #clearedDeletedLeftovers = false;
  #indexMemoriesInBackground = async () => {
    if (this.#indexingMemories || this.guestMode) return;
    this.#indexingMemories = true;
    try {
      if (!this.#clearedDeletedLeftovers) {
        await this.backendActor.forget_deleted_workspaces();
        this.#clearedDeletedLeftovers = true;
      }
      // Bounded so a batch that never clears can't loop forever; the rest waits for next time.
      for (let round = 0; round < 50; round++) {
        const batch = await this.backendActor.list_unindexed_memories(32);
        if (batch.length === 0) break;
        const keep = batch.filter((m) => isWorthRemembering(m.user_text));
        const vectors = keep.length > 0 ? await this.#embed(keep.map(indexText)) : [];
        if (vectors.length !== keep.length) throw new Error('embedding count mismatch');
        const byId = new Map(keep.map((m, i) => [m.id, vectors[i]]));
        const done = await this.backendActor.index_memories(batch.map((m) => [m.id, byId.get(m.id) || []]));
        if (done === 0) break; // nothing stored: stop rather than loop forever
      }
    } catch (err) {
      console.error('[Skippy recall] indexing paused until next time:', err);
    } finally {
      this.#indexingMemories = false;
    }
  };

  // Pillar 19 — the "Critic Loop." Stand-in trigger for "post-mission
  // debrief" until that's a real dedicated feature (confirmed 2026-06-22):
  // fires whenever a workspace is archived OR deleted, i.e. whenever a chat
  // is genuinely closed (extended to delete 2026-07-19, see
  // #resolveCriticLoop). Skipped entirely for an empty/unused workspace —
  // no point self-critiquing a conversation that never happened.
  #runCriticLoop = async (history) => {
    if (history.length === 0) return;
    try {
      const response = await fetch(`${PROXY_URL}/critic-loop`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({ history: history.map(({ role, content }) => ({ role, content })) }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Critic Loop failed.');
      await this.backendActor.record_evolution_event(data.deltas, data.summary);
      this.evolutionProfile = await this.backendActor.get_my_evolution_profile();
      this.#render();
    } catch (err) {
      console.error('[Skippy] Critic Loop failed:', err);
    }
  };

  #restoreWorkspace = async (id) => {
    await this.backendActor.restore_workspace(id);
    this.workspaces = await this.backendActor.list_my_workspaces();
    this.#render();
  };

  #deleteActiveWorkspaceForever = async () => {
    if (
      !window.confirm(
        "Permanently delete this conversation? Skippy will forget all of it, and this cannot be undone. To keep it, cancel and use Save to Skippy's memory instead.",
      )
    ) {
      return;
    }
    // Captured/resolved BEFORE delete_workspace, which removes the record
    // outright — mark_critic_loop_resolved needs the workspace to still
    // exist, and #loadWorkspaces below switches away and overwrites
    // this.history same as #archiveActiveWorkspace's closingHistory capture.
    const closingHistory = this.history;
    const workspaceId = this.activeWorkspaceId;
    await this.#resolveCriticLoop(workspaceId, closingHistory);
    await this.backendActor.delete_workspace(workspaceId);
    await this.#loadWorkspaces();
  };

  #deleteSavedWorkspace = async (id, name) => {
    if (!window.confirm(`Permanently delete "${name}"? Skippy will forget all of it, and this cannot be undone.`)) return;
    await this.backendActor.delete_workspace(id);
    this.workspaces = await this.backendActor.list_my_workspaces();
    this.#render();
  };

  #activeWorkspace = () => this.workspaces.find((w) => w.id === this.activeWorkspaceId);

  // Pillar 10 extension (Phase 5.6.1) — pinned per-workspace context, saved
  // on submit rather than tracked reactively (same DOM-read-on-submit
  // pattern as #saveProfile) so typing in this box doesn't fight with the
  // mic's own re-renders firing on every interim speech result.
  #saveScratchpad = async (e) => {
    e.preventDefault();
    const value = e.target.elements.scratchpadText.value;
    await this.backendActor.update_scratchpad(this.activeWorkspaceId, value);
    this.workspaces = await this.backendActor.list_my_workspaces();
    this.statusMessage = 'Scratchpad saved.';
    this.#render();
  };

  // Pillar 10 extension (Phase 5.6.1) — purely a visual/organizational pin;
  // per Pillar 6's "global, not siloed" rule, this never changes what RAG
  // actually retrieves, only what's displayed as "active for this project."
  #toggleAssociatedManual = async (manualName, checked) => {
    const workspace = this.#activeWorkspace();
    const current = new Set(workspace?.associated_manuals?.[0] ?? []);
    if (checked) current.add(manualName);
    else current.delete(manualName);
    await this.backendActor.update_associated_manuals(this.activeWorkspaceId, [...current]);
    this.workspaces = await this.backendActor.list_my_workspaces();
    this.#render();
  };

  // Pillar 10 extension (Phase 5.6.1) — a separate synthesis call (proxy
  // /project-brief), distinct from #exportWorkspace's verbatim transcript
  // dump. Downloads the result the same blob-download way as the export.
  #generateProjectBrief = async () => {
    if (this.history.length === 0) {
      window.alert('Nothing to summarize yet — this workspace has no conversation history.');
      return;
    }
    const workspace = this.#activeWorkspace();
    this.statusMessage = 'Generating project brief (this can take a moment)...';
    this.#render();
    try {
      const response = await fetch(`${PROXY_URL}/project-brief`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({
          history: this.history.map(({ role, content }) => ({ role, content })),
          title: workspace?.name || 'Workspace',
        }),
      });
      const data = await response.json();
      if (!response.ok) throw new Error(data.error || 'Failed to generate brief.');

      const doc = new Document({
        sections: [
          {
            children: [
              ...projectBriefMetadataParagraphs(workspace),
              ...markdownToDocxParagraphs(data.brief),
            ],
          },
        ],
      });
      const blob = await Packer.toBlob(doc);
      // Pillar 22 — cached so #saveProjectBriefToMemory doesn't have to re-run
      // this whole LLM synthesis call just to save what was already generated.
      this.lastProjectBrief = {
        bytes: new Uint8Array(await blob.arrayBuffer()),
        title: workspace?.name || 'Workspace',
      };
      const url = URL.createObjectURL(blob);
      const link = document.createElement('a');
      link.href = url;
      const slug = (workspace?.name || 'workspace').toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-|-$/g, '');
      link.download = `${slug || 'skippy-workspace'}-brief-${new Date().toISOString()}.docx`;
      link.click();
      URL.revokeObjectURL(url);
      this.statusMessage = 'Project brief downloaded.';
    } catch (err) {
      this.statusMessage = `Couldn't generate project brief: ${err.message}`;
    }
    this.#render();
  };

  #saveProjectBriefToMemory = () => {
    if (!this.lastProjectBrief) return;
    const { bytes, title } = this.lastProjectBrief;
    this.#saveArtifact(
      'project_brief',
      bytes,
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      title,
      this.#promptForArtifactNote(),
    );
  };

  // Dual-Voice routing (Pillar 18) needs to boost the singing voice's
  // playback level above the conversational voice's native loudness (the
  // cloned singing voice renders quieter at the source — confirmed live
  // 2026-06-23 — and a plain <audio> element's .volume is capped at 1.0, so
  // there's no way to amplify past native level without an actual gain
  // node). createMediaElementSource can only be called ONCE per <audio>
  // element ever (a second call throws), so this graph is built once, here,
  // and reused for every subsequent #speak call rather than rebuilt per call.
  #ensureAudioGraph() {
    if (this.audioContext) return;
    const AudioContextImpl = window.AudioContext || window.webkitAudioContext;
    if (!AudioContextImpl) return; // no Web Audio support — native 1.0 volume only
    this.audioContext = new AudioContextImpl();
    const source = this.audioContext.createMediaElementSource(this.premiumAudioEl);
    this.gainNode = this.audioContext.createGain();
    source.connect(this.gainNode).connect(this.audioContext.destination);
  }

  #unlockAudioPlayback() {
    // Must run synchronously inside a real user-gesture handler (no awaits
    // before this). Mobile browsers track "may autoplay" per *element
    // instance* once it's successfully played from a genuine tap — playing
    // a silent clip here lets this same element play Premium audio later,
    // even though that later call happens deep inside an async chain with
    // no gesture of its own.
    if (this.audioUnlocked) return;
    this.#ensureAudioGraph();
    this.premiumAudioEl.src = SILENT_AUDIO_DATA_URI;
    this.premiumAudioEl
      .play()
      .then(() => {
        this.premiumAudioEl.pause();
        this.audioUnlocked = true;
        console.log('[Skippy] audio playback unlocked');
      })
      .catch((err) => {
        console.warn('[Skippy] audio unlock failed:', err.name, err.message);
      });
  }

  #setUpRecognition() {
    this.recognition = new SpeechRecognitionImpl();
    this.recognition.continuous = true;
    this.recognition.interimResults = true;
    this.recognition.lang = 'en-US';

    this.recognition.onstart = () => {
      console.log('[Skippy] speech recognition started');
      this.recognitionActive = true;
      // Each restart is a fresh listening window — see the emergency-phrase
      // interim check below, which needs to fire again for a phrase spoken
      // just after a restart rather than staying permanently armed-off.
      this.#emergencyPhraseArmed = true;
    };

    this.recognition.onresult = (event) => {
      for (let i = event.resultIndex; i < event.results.length; i++) {
        const result = event.results[i];
        if (!result.isFinal) {
          this.liveTranscript = result[0].transcript;
          console.log('[Skippy] interim transcript:', this.liveTranscript);
          // Cut Skippy off the instant the wake word is heard, rather than
          // waiting for the rest of the barge-in phrase to finish being
          // transcribed — saying "Skippy" alone is enough to shut him up.
          if (this.isSpeaking && this.liveTranscript.toLowerCase().includes('skippy')) {
            this.#stopSpeaking();
            this.statusMessage = "I'm listening...";
          }
          // Real bug found 2026-07-27: on a phone nobody's touching, Android
          // Chrome's SpeechRecognition restarts itself (a real "no speech in
          // range" cycle, audible as a repeating start/stop chime) far more
          // often than it finalizes a result — a short phrase can get cut
          // off mid-utterance by a restart before ever becoming a `final`
          // result, so #handleFinalChunk's normal STAND_DOWN_PHRASES/
          // OPEN_COMMS_PHRASES check (which only runs on final chunks, after
          // a 700ms debounce) can simply never see it. For these two phrases
          // specifically, speed/reliability beats waiting for a clean final
          // transcript — same reasoning as the barge-in check just above —
          // so act the instant the INTERIM transcript matches, don't wait.
          // See #tryHandleEmergencyPhrase — also called from the top of
          // #handleFinalChunk as a second catch, since some Android/WebView
          // combos never deliver interim results at all despite
          // interimResults being set, making this call a silent no-op there.
          this.#tryHandleEmergencyPhrase(this.liveTranscript);
          this.#render();
          continue;
        }

        const chunk = result[0].transcript;
        console.log('[Skippy] interim transcript (final):', chunk);
        this.liveTranscript = '';
        this.#handleFinalChunk(chunk);
      }
    };

    this.recognition.onend = () => {
      console.log('[Skippy] speech recognition ended');
      this.recognitionActive = false;
      if (this.state !== 'idle' && !this.stopRequested) {
        if (this.isSpeaking && App.#IS_ANDROID) {
          // TTS has audio focus — restarting now causes a double-dong on Android
          // and immediately picks up speaker audio. Set a flag; onended restarts us.
          this._restartRecognitionAfterTTS = true;
        } else {
          // See #muteRecognitionBriefly — this covers both the deliberate
          // post-TTS stop() it issues (the common case: recognition was
          // still running straight through TTS ending) and the Android
          // died-mid-speech case above once its own onended sets the same
          // timestamp. A stale/expired timestamp (any ordinary restart
          // unrelated to TTS) restarts immediately, unchanged from before.
          const muteRemaining = this._postTtsMuteUntil - Date.now();
          if (muteRemaining > 0) {
            setTimeout(() => {
              if (this.state !== 'idle' && !this.stopRequested) this.#startRecognition();
            }, muteRemaining);
          } else {
            this.#startRecognition();
          }
        }
      }
    };

    this.recognition.onerror = (event) => {
      console.error('[Skippy] speech recognition error:', event.error, event.message);
      this.statusMessage = `Speech recognition error: ${event.error}`;
      this.#render();
    };
  }

  #startRecognition() {
    if (this.recognitionActive) {
      console.warn('[Skippy] recognition already active, skipping start()');
      return;
    }
    try {
      this.recognition.start();
    } catch (err) {
      // Real bug caught on a real device 2026-07-27: "Failed to execute
      // 'start' on 'SpeechRecognition': recognition has already started" —
      // our own recognitionActive flag said it was safe to start (false),
      // but the browser's actual native state disagreed. Almost certainly
      // async cleanup lag after the aggressive restart cycling already
      // documented on this device (onend fires and sets recognitionActive
      // false slightly before the underlying native session has genuinely
      // torn down). Previously this permanently left recognitionActive
      // false while the mic was, per the browser's own error, still
      // actually running — every later restart attempt hit the exact same
      // error forever, with no recovery, which is exactly what "Skippy
      // stopped hearing me" looks like from the outside. Correct our own
      // bookkeeping to match reality instead of treating this as fatal.
      if (err.name === 'InvalidStateError') {
        console.warn('[Skippy] start() raced an already-running recognition — correcting state, not restarting');
        this.recognitionActive = true;
        return;
      }
      console.error('[Skippy] recognition.start() threw:', err);
      this.statusMessage = `Couldn't start the microphone: ${err.message}`;
      this.#render();
    }
  }

  // Real bug found on a real device 2026-07-28: #setUpRecognition previously
  // only ever ran once, in the constructor, so every restart since app load
  // — including the emergency mic-contention "clean renegotiate" stop/start
  // — reused the exact same native SpeechRecognition object. Confirmed live:
  // once that object gets wedged by the emergency's second getUserMedia
  // stream (repeating open/close chime, zero results, no self-heal even
  // after standing down), no amount of stop()/start() on THAT SAME instance
  // ever recovers it — only a full page reload (a fresh object) did, in
  // testing. Discard and rebuild the whole native instance instead of
  // trusting it to come back to life on its own. Handlers are nulled before
  // abort() so a late event from the dying instance can't fire against
  // whatever this.recognition points to by the time it arrives.
  #resetRecognition() {
    if (this.recognition) {
      this.recognition.onstart = null;
      this.recognition.onresult = null;
      this.recognition.onend = null;
      this.recognition.onerror = null;
      try {
        this.recognition.abort();
      } catch {
        // already stopped/dead — nothing to clean up
      }
    }
    this.recognitionActive = false;
    this.#setUpRecognition();
  }

  // How long to actually stop capturing audio right when TTS ends, before
  // recognition resumes. Real bug found 2026-08-05: on phone speaker (no
  // headphones), his own audio's room echo/reverb tail can get finalized by
  // SpeechRecognition as a short, GARBLED result — one or two words that
  // bear little resemblance to what he actually said. #isLikelySelfEcho
  // can't catch this: its whole mechanism is word overlap against his last
  // reply, but a garbled fragment has near-zero overlap by nature, which is
  // structurally indistinguishable from a genuine short reply ("no", "why")
  // by content alone. Rather than guess at content, stop listening for this
  // short a beat while the echo is loudest, then resume with a clean
  // buffer — same tradeoff already accepted once for the equivalent
  // dispatch-side cooldown (2026-07-11: a genuine reply spoken in this
  // exact window can be missed), just applied to capture instead of
  // dispatch, and much shorter than that rejected flat cooldown.
  static #POST_TTS_MUTE_MS = 500;
  // Android gets twice as long (Sean, 2026-10-08): on a phone speaker the tail of his own reply
  // was still in the room when the mic reopened, so he kept hearing himself. A getter, not a
  // field, because #IS_ANDROID is declared further down and static fields initialise in order.
  static #POST_TTS_MUTE_MS_ANDROID = 1000;
  static get #postTtsMuteMs() {
    return App.#IS_ANDROID ? App.#POST_TTS_MUTE_MS_ANDROID : App.#POST_TTS_MUTE_MS;
  }

  // Called from every TTS-completion site (premium segments, premium
  // error-after-start, Economy, karaoke song playback) once a reply has
  // genuinely finished. If recognition is still running (the common case —
  // it stays active straight through TTS for barge-in), stop it now; onend
  // sees _postTtsMuteUntil in the future and delays the restart accordingly
  // instead of resuming with zero gap. If recognition already died mid-TTS
  // (the Android onended-during-isSpeaking quirk, _restartRecognitionAfterTTS
  // already true), the caller just needs the timestamp set before it
  // restarts — see each call site.
  #muteRecognitionBriefly() {
    this._postTtsMuteUntil = Date.now() + App.#postTtsMuteMs;
    if (this.recognition && this.recognitionActive) {
      try {
        this.recognition.stop(); // onend restarts us after the mute window
      } catch {
        // already stopping — onend will still fire and see the timestamp
      }
    }
  }

  // How long after TTS ends to ignore mic input for the BACKGROUND SPEAKER-
  // RECOGNITION SCORE ONLY (#startSpeakerRecognition below) — his own voice
  // scoring as a false-positive match. This does NOT gate whether a message
  // reaches Skippy as a new turn anymore; see #isLikelySelfEcho for that.
  // 2026-07-11: raising this to fix a self-hearing bug (flat 1200ms let some
  // replies' audio tail slip past it) turned out to also block genuine
  // immediate user follow-ups from starting a new turn at all — confirmed
  // live, natural conversation continuation broke, requiring the user to
  // re-say a trigger phrase. Time-based blocking and "is this really his own
  // voice" are different questions; only the latter still needs a window
  // this wide, since voice-timbre persistence isn't tied to word content.
  static #SPEAK_COOLDOWN_MS = 2500; // ms to ignore mic after TTS ends

  static #computeSpeakCooldownMs(textLength) {
    return Math.min(App.#SPEAK_COOLDOWN_MS + Math.round(textLength * 3), 4500);
  }

  // Short, fixed buffer for #handleFinalChunk's conversational gate — just
  // covers the literal instant hardware/audio-buffer overlap right at
  // onended. #isLikelySelfEcho (content-based) does the real work of
  // catching a delayed self-transcription without blocking real speech.
  static #FINAL_CHUNK_MIN_GAP_MS = 500;

  // How long #handleFinalChunk waits after a final chunk before dispatching
  // it, in case Chrome's recognition restart split one utterance into two
  // "final" results — merges anything that arrives within this window
  // instead of sending the first fragment as a complete question. User's
  // explicit call 2026-07-11: prefer a small fixed delay on every reply
  // over a heuristic that guesses wrong sometimes in either direction.
  static #UTTERANCE_MERGE_DELAY_MS = 700;

  // A final chunk counts as Skippy's own audio getting mis-transcribed, not
  // a real new user turn, if it heavily overlaps his last reply's words and
  // arrived reasonably soon after he stopped talking. See lastSpokenText's
  // declaration for the two confirmed-live incidents this targets.
  #isLikelySelfEcho(chunk) {
    if (!this.lastSpokenText) {
      console.log('[Skippy self-echo] no lastSpokenText to compare against — treating as genuine:', chunk);
      return false;
    }
    const msSinceSpeak = Date.now() - this.lastSpeakEndTime;
    // A long chunk that is nearly all his own last reply is his echo whenever it turns up: on a
    // phone the recogniser can hand back a whole reply well after he stopped (2026-10-08, a full
    // reply came back word for word as "You:"). Nobody says eight of his words back by chance.
    const chunkWords = chunk.trim().split(/\s+/).filter(Boolean).length;
    if (chunkWords >= 8 && msSinceSpeak <= 45000 && wordOverlapRatio(chunk, this.lastSpokenText) >= 0.8) {
      console.log(`[Skippy self-echo] long chunk, ${chunkWords} words, nearly all from his last reply (${msSinceSpeak}ms ago) - dropping:`, chunk);
      return true;
    }
    if (msSinceSpeak > 8000) {
      console.log(`[Skippy self-echo] ${msSinceSpeak}ms since last speak — too stale to compare, treating as genuine:`, chunk);
      return false;
    }
    const ratio = wordOverlapRatio(chunk, this.lastSpokenText);
    // Logged unconditionally (not just on match) — added 2026-07-19 after a
    // real live incident where short, garbled mic-echo fragments ("otherwise",
    // "you") slipped past this check and got treated as genuine new turns.
    // Whether that was a barge-in stale-reference race (see #stopSpeaking's
    // fix, same date) or a different gap, this makes the NEXT occurrence
    // provable from the console instead of guessed at.
    console.log(`[Skippy self-echo] chunk="${chunk}" ratio=${ratio.toFixed(2)} (need >=0.6) msSinceSpeak=${msSinceSpeak} lastSpokenText="${this.lastSpokenText.slice(0, 80)}"`);
    return ratio >= 0.6;
  }

  // The double-dong/audio-focus glitch that af78bfe's restart deferral (below,
  // in onend) fixes is Android-specific — deferring unconditionally on every
  // platform meant that if recognition happened to naturally end mid-reply
  // (Chrome does this periodically even with continuous: true), the mic went
  // dead until TTS finished, killing barge-in for the rest of that reply on
  // desktop too. Scoped the deferral to Android only so desktop keeps
  // restarting immediately, restoring barge-in there.
  static #IS_ANDROID = /Android/i.test(navigator.userAgent);

  // Shared by the interim-transcript check in onresult (fires the instant a
  // match is heard) and the top of #handleFinalChunk below (fires on every
  // final result, before any other gate) — "open comms"/"stand down"/"go
  // dark" are a safety-critical override, not normal conversation, so they
  // deliberately bypass isSpeaking/self-echo/debounce entirely rather than
  // deferring to them. Returns true if a phrase matched and was handled, so
  // callers can short-circuit rather than also treating it as a normal
  // message.
  #tryHandleEmergencyPhrase = (rawText) => {
    if (!this.emergencyActive || this.guestMode || !this.#emergencyPhraseArmed) return false;
    const lower = rawText.toLowerCase();
    if (STAND_DOWN_PHRASES.some((phrase) => lower.includes(phrase))) {
      this.#emergencyPhraseArmed = false;
      this.#standDownEmergency(rawText);
      return true;
    }
    if (OPEN_COMMS_PHRASES.some((phrase) => lower.includes(phrase))) {
      this.#emergencyPhraseArmed = false;
      this.#openComms(rawText);
      return true;
    }
    if (GO_DARK_PHRASES.some((phrase) => lower.includes(phrase))) {
      this.#emergencyPhraseArmed = false;
      this.#goDark(rawText);
      return true;
    }
    return false;
  };

  #handleFinalChunk = (chunk) => {
    // Checked first, before any other gate — see #tryHandleEmergencyPhrase's
    // comment. Some Android/WebView combos never deliver interim results at
    // all despite interimResults being set, which would make the onresult
    // check above a silent no-op; this is the guaranteed second catch.
    if (this.#tryHandleEmergencyPhrase(chunk)) return;
    // Discard anything the mic picked up while Skippy is speaking — prevents
    // his own audio output from looping back through speech recognition and
    // triggering a new reply. Barge-in is unaffected (it fires on interim
    // results in onresult, not here).
    if (this.isSpeaking) return;
    // Also discard results that are either (a) right at the instant audio
    // stopped (hardware buffer overlap) or (b) heavily overlap what Skippy
    // just said (his own audio finalized late by the recognition engine) —
    // see #isLikelySelfEcho. Content-matching instead of a long flat timer
    // means a genuine new user follow-up right after he stops talking still
    // goes through immediately, instead of requiring a fresh trigger phrase
    // (confirmed live 2026-07-11: a long flat cooldown broke exactly that).
    // Skip the flat timing cooldown when waiting on ANY pending confirmation
    // — a fast real reply shouldn't be discarded just for arriving quickly.
    // But only skip the CONTENT self-echo check for the short, one-word-style
    // confirmations (karaoke offer, web-search permission, roster step) —
    // those replies are brief enough that echo risk is a non-issue. The
    // Contacts/email states speak much longer replies (a full drafted email
    // read back), and live-tested 2026-07-15 confirmed Skippy hearing his
    // OWN readback got misread as a new revision instruction. Keeping
    // #isLikelySelfEcho active for those costs nothing for a genuine short
    // reply ("good to go" has near-zero word overlap with a paragraph-long
    // readback anyway) while catching an actual echo of that readback.
    const awaitingConfirmation =
      this.pendingKaraokeOffer || !!this.pendingWebSearchQuery || !!this.pendingRosterStep ||
      !!this.pendingContactDisambiguation || !!this.pendingEmailContact || !!this.pendingEmailDraft ||
      this.pendingEmailRecipientPrompt;
    // ...and only for a SHORT answer. Found live 2026-10-08: his own karaoke offer ("Oh, now THAT
    // got my attention...") was heard back while the offer was pending, sailed through here
    // unchecked, and was taken as the answer - it used the offer up, so the real "yes" a moment
    // later landed as ordinary chat. A long chunk gets the echo check whatever is pending; a real
    // yes is a few words.
    const chunkWordCount = chunk.trim().split(/\s+/).filter(Boolean).length;
    const skipSelfEchoCheck =
      (this.pendingKaraokeOffer || !!this.pendingWebSearchQuery || !!this.pendingRosterStep) && chunkWordCount < 5;
    if (
      (!awaitingConfirmation && Date.now() - this.lastSpeakEndTime < App.#FINAL_CHUNK_MIN_GAP_MS) ||
      (!skipSelfEchoCheck && this.#isLikelySelfEcho(chunk))
    ) {
      return;
    }
    if (this.state === 'listening') {
      const lowerChunk = chunk.toLowerCase();
      const matchedPhrase = TRIGGER_PHRASES.find((phrase) =>
        lowerChunk.includes(phrase),
      );

      if (matchedPhrase) {
        const matchIndex = lowerChunk.indexOf(matchedPhrase);
        const remainder = chunk.slice(matchIndex + matchedPhrase.length).trim();
        this.noteBuffer = remainder;
        this.state = 'dictating';
      } else if (chunk.trim() && WAKE_WORD_NOISE_ONLY.test(chunk.trim())) {
        // Pure wake-word noise ("skip", "skips") with nothing else — drop it
        // rather than dispatching. See WAKE_WORD_NOISE_ONLY's comment above.
        console.log('[Skippy] dropping wake-word-only noise, not dispatching:', chunk.trim());
      } else if (chunk.trim()) {
        // Not a note-taking trigger phrase — buffer it briefly instead of
        // dispatching immediately. Chrome's SpeechRecognition can end and
        // restart on its own mid-utterance even with continuous: true
        // (documented Chrome quirk, see #IS_ANDROID's restart-deferral
        // comment) — a genuine long sentence can get split into two "final"
        // results, and dispatching the first fragment right away meant
        // Skippy replied to half a sentence, confirmed live 2026-07-11.
        // Waiting a short beat to see if more speech follows and merging it
        // in fixes that at the cost of a small fixed delay on every reply.
        const trimmedChunk = chunk.trim();
        const pendingLower = this.#pendingUtterance.toLowerCase();
        const chunkLower = trimmedChunk.toLowerCase();
        if (this.#pendingUtterance && chunkLower.startsWith(pendingLower)) {
          // Mobile Chrome quirk (confirmed live 2026-07-14, snowballing
          // "so so so doing so doing a..." transcripts): on a flaky mobile
          // connection, SpeechRecognition periodically re-sends the ENTIRE
          // accumulated transcript as a new "final" result instead of just
          // the new words. The new chunk already contains everything we
          // have, so replace it rather than appending or every word doubles.
          this.#pendingUtterance = trimmedChunk;
        } else if (this.#pendingUtterance && pendingLower.startsWith(chunkLower)) {
          // New chunk is a stale/shorter repeat of what we already have —
          // ignore it rather than appending a duplicate.
        } else {
          this.#pendingUtterance = this.#pendingUtterance
            ? `${this.#pendingUtterance} ${trimmedChunk}`
            : trimmedChunk;
        }
        clearTimeout(this.#pendingUtteranceTimer);
        this.#pendingUtteranceTimer = setTimeout(() => {
          const finalText = this.#pendingUtterance;
          this.#pendingUtterance = '';
          this.#pendingUtteranceTimer = null;
          console.log('[Skippy] dispatching final transcript to proxy:', finalText);
          this.#askSkippy(finalText);
        }, App.#UTTERANCE_MERGE_DELAY_MS);
      }
    } else if (this.state === 'dictating') {
      this.noteBuffer = `${this.noteBuffer} ${chunk}`.trim();
    }

    this.#render();
  };

  #startListening = async () => {
    if (!this.recognition) return;

    // Synchronous, first thing, still inside the click's call stack —
    // this is what makes the unlock count as user-gesture-initiated.
    this.#unlockAudioPlayback();

    if (!window.isSecureContext) {
      console.error('[Skippy] refusing to start mic: insecure context', window.location.href);
      this.statusMessage =
        "Microphone access needs a secure context (https, or localhost) — this page isn't one.";
      this.#render();
      return;
    }

    try {
      console.log('[Skippy] requesting microphone permission...');
      const stream = await navigator.mediaDevices.getUserMedia({ audio: true });
      stream.getTracks().forEach((track) => track.stop());
      console.log('[Skippy] microphone permission granted');
    } catch (err) {
      console.error('[Skippy] getUserMedia failed:', err.name, err.message);
      this.statusMessage = `Microphone access failed (${err.name}): ${err.message}`;
      this.#render();
      return;
    }

    this.stopRequested = false;
    this.state = 'listening';
    this.statusMessage = '';
    this.#startRecognition();
    // Speaker-ID's own separate mic stream (needed for raw-audio WavLM
    // comparison — the Web Speech API above only ever exposes transcripts,
    // not audio) rides the same on/off window as the main mic button now,
    // not the whole login session.
    if (this.hasEnrolledVoice && !this.guestMode) {
      this.#startSpeakerRecognition();
    }
    this.#render();
  };

  #stopListening = () => {
    if (!this.recognition) return;
    this.stopRequested = true;
    this.state = 'idle';
    this.noteBuffer = '';
    this.liveTranscript = '';
    // Cancel any merge-buffered utterance still waiting to dispatch — the
    // user explicitly stopped listening, so it shouldn't fire after the fact.
    clearTimeout(this.#pendingUtteranceTimer);
    this.#pendingUtteranceTimer = null;
    this.#pendingUtterance = '';
    this.recognition.stop();
    this.#stopSpeakerRecognitionFn();
    this.#render();
  };

  #cancelDictation = () => {
    this.noteBuffer = '';
    this.liveTranscript = '';
    this.state = 'listening';
    this.#render();
  };

  // Shared by the voice dictation flow (#saveNote, content gathered
  // incrementally into noteBuffer) and the typed one-shot flow
  // (#sendTextMessage, content already complete at submit time) — the
  // actual canister write + Notes Vault refresh is identical either way.
  #persistNote = async (content) => {
    const timestamp = new Date().toISOString();
    const title = content.split(/\s+/).slice(0, 6).join(' ');

    this.statusMessage = 'Saving note...';
    this.#render();

    await this.backendActor.add_manual_section(
      NOTES_MANUAL,
      timestamp,
      title,
      content,
    );

    this.statusMessage = 'Note saved.';
    if (this.selectedManual === NOTES_MANUAL) {
      await this.#refreshSections();
    } else {
      this.#render();
    }
  };

  #saveNote = async () => {
    const content = this.noteBuffer.trim();
    if (!content) {
      this.#cancelDictation();
      return;
    }

    this.noteBuffer = '';
    this.state = 'listening';
    await this.#persistNote(content);
    await this.#askSkippy(content);
  };

  // Implements Pillar 3's precedence rules: thinking-hat is one-shot and
  // model-only (mode unchanged); steel-rain unifies tactical persona + the
  // Tactical Brain in one trigger; be-yourself/behave switch the sticky
  // operational mode (Everyday Brain); otherwise stay on whatever mode/brain
  // was already active.
  #detectModeAndBrain(text) {
    const result = this.#detectModeAndBrainCore(text);
    // Sticky Super Brain override — applied after all the one-shot/mode
    // logic below, so it wins over the default "everyday" brain but never
    // fights Steel Rain's deliberately fast Tactical brain while that mode
    // is actually active. Guest Mode's own lock (inside Core, above) always
    // takes precedence regardless.
    if (this.superBrainLocked && !this.guestMode && result.brain !== 'tactical') {
      return { ...result, brain: 'heavy_hitter' };
    }
    return result;
  }

  #detectModeAndBrainCore(text) {
    // Pillar 15 — Guest Mode locks the brain/persona that was active the
    // moment it was enabled; no trigger phrase (voice or typed) can change
    // either while it's on.
    if (this.guestMode) {
      return {
        mode: this.operationalMode,
        brain: this.operationalMode === 'tactical' ? 'tactical' : 'everyday',
      };
    }

    const lower = text.toLowerCase();

    if (lower.includes(THINKING_HAT_PHRASE)) {
      const remainder = lower.replace(THINKING_HAT_PHRASE, '');
      const ack = isTrivialRemainder(remainder) ? THINKING_HAT_BARE_ACKNOWLEDGMENT : undefined;
      return { mode: this.operationalMode, brain: 'heavy_hitter', ack };
    }
    const steelRainPhrase = STEEL_RAIN_PHRASES.find((phrase) => lower.includes(phrase));
    if (steelRainPhrase) {
      const remainder = lower.replace(steelRainPhrase, '');
      const ack = isTrivialRemainder(remainder) ? MODE_SWITCH_ACKNOWLEDGMENTS.tactical : undefined;
      return { mode: 'tactical', brain: 'tactical', ack };
    }
    const focusPhrase = FOCUS_MODE_PHRASES.find((phrase) => lower.includes(phrase));
    if (focusPhrase) {
      const remainder = lower.replace(focusPhrase, '');
      const ack = isTrivialRemainder(remainder) ? MODE_SWITCH_ACKNOWLEDGMENTS.focus : undefined;
      return { mode: 'focus', brain: 'tactical', ack };
    }
    if (lower.includes('skippy')) {
      for (const [phrase, mode] of Object.entries(MODE_TRIGGER_PHRASES_WITH_LEAD_IN)) {
        if (lower.includes(phrase)) {
          const remainder = lower.replace('skippy', '').replace(phrase, '');
          const ack = isTrivialRemainder(remainder) ? MODE_SWITCH_ACKNOWLEDGMENTS[mode] : undefined;
          return { mode, brain: 'everyday', ack };
        }
      }
    }
    return {
      mode: this.operationalMode,
      brain: this.operationalMode === 'tactical' ? 'tactical' : this.operationalMode === 'focus' ? 'focus' : 'everyday',
    };
  }

  // Records a completed turn (real or canned) in local + canister history,
  // capped to MAX_LOCAL_HISTORY — shared by both the normal OpenRouter path
  // and the bare-trigger-phrase acknowledgment path below.
  #recordTurn(userText, assistantText, { userImageDataUrl } = {}) {
    const now = Date.now();
    this.history.push(
      // "Skippy Eyes" — imageDataUrl attached ONLY to this local `history`
      // entry (the on-screen transcript mirror), never to contextHistory
      // below. The canister only ever stores plain text (assistantText,
      // Skippy's description of the photo) — the photo itself is visible
      // only until the next reload/login, by design. See CLAUDE.md.
      { role: 'user', content: userText, timestamp: now, ...(userImageDataUrl ? { imageDataUrl: userImageDataUrl } : {}) },
      { role: 'assistant', content: assistantText, timestamp: now },
    );
    if (this.history.length > MAX_LOCAL_HISTORY) {
      this.history.splice(0, this.history.length - MAX_LOCAL_HISTORY);
    }

    // Async Janitor: separate context copy, identical to the display copy
    // above at push time. contextAssistantEntry is captured by reference so
    // the background compression pass below can swap its .content in place
    // without re-searching the array — display `history` above is never
    // touched by any of this, so what's on screen never changes.
    const contextAssistantEntry = { role: 'assistant', content: assistantText, timestamp: now };
    this.contextHistory.push({ role: 'user', content: userText, timestamp: now }, contextAssistantEntry);
    if (this.contextHistory.length > MAX_LOCAL_HISTORY) {
      this.contextHistory.splice(0, this.contextHistory.length - MAX_LOCAL_HISTORY);
    }

    const workspaceId = this.activeWorkspaceId;
    // Fire-and-forget: the canister is the source of truth for the *next*
    // login's history, but this turn's reply already played — a failure
    // here shouldn't block or re-render the UI around it. append_turn now
    // returns the timestamp it recorded, which the Janitor pass needs to
    // address this exact turn later (see #compressTurnInBackground).
    this.backendActor
      .append_turn(workspaceId, userText, assistantText)
      .then((canisterTimestamp) => {
        this.#compressTurnInBackground(assistantText, contextAssistantEntry, workspaceId, canisterTimestamp);
      })
      .catch((err) => {
        console.error('[Skippy] failed to persist conversation turn:', err);
      });

    // Pillar 25 (What Skippy Knows) — much lighter cadence than the Janitor's
    // every-turn compression above; a deliberate look for new standing facts
    // every FACT_EXTRACTION_INTERVAL turns, not per-turn housekeeping.
    this.turnsSinceFactExtraction += 1;
    if (this.turnsSinceFactExtraction >= FACT_EXTRACTION_INTERVAL) {
      this.turnsSinceFactExtraction = 0;
      this.#extractFactsInBackground();
      this.#indexMemoriesInBackground();
    }
  }

  // Async Janitor (2026-07-10) — kills the conversation-history verbosity
  // snowball (a rambling reply teaches the model to keep rambling on later
  // turns, via its own stored history) by compressing each assistant turn
  // down to a dense one-liner in the background, in contextHistory only.
  // Fires only after the raw reply is already on screen and already
  // durably saved — never awaited by any caller, never on the critical
  // path, never touches the display copy. Any failure here just leaves the
  // raw text in place in contextHistory, which was already complete and
  // correct before this ever ran — nothing to roll back.
  #compressTurnInBackground = async (rawText, contextAssistantEntry, workspaceId, canisterTimestamp) => {
    if (rawText.length < 200) return; // already dense enough, not worth a call
    try {
      const response = await fetch(`${PROXY_URL}/compress-turn`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({ text: rawText }),
      });
      if (!response.ok) return;
      const { compressed } = await response.json();
      if (!compressed) return;
      // Swap by direct reference — cheap, no re-search needed. Harmless even
      // if this entry has since been trimmed off contextHistory by
      // MAX_LOCAL_HISTORY; it just mutates an orphaned object at that point.
      // `compressed: true` tells the proxy to pull this entry out of the
      // normal turn sequence and fold it into a separate context note
      // instead of sending it as a fake assistant turn — confirmed live
      // 2026-07-10 that leaving compressed text in the assistant role (even
      // with an explicit "don't imitate this" instruction) makes the model
      // pattern-match the shorthand format into its own live replies.
      contextAssistantEntry.content = compressed;
      contextAssistantEntry.compressed = true;
      if (this.backendActor) {
        await this.backendActor.overwrite_turn_content(workspaceId, canisterTimestamp, compressed);
      }
    } catch (err) {
      console.error('[Skippy] Janitor compression failed — keeping raw text in context:', err);
    }
  };

  // A new utterance always wins over whatever Skippy is currently saying or
  // still waiting on — barging in is the whole point of a voice trigger
  // phrase like "Skippy, behave" ("I don't want to wait for him to finish
  // before I can switch modes"). mySeq lets a late-arriving response from a
  // since-superseded request detect that it's stale and discard itself.
  #embed = async (texts) => {
    const response = await fetch(`${PROXY_URL}/embed`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
      body: JSON.stringify({ texts }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Embedding request failed.');
    return data.embeddings;
  };

  // Tavily, via the proxy's fixed /web-search route — see CLAUDE.md Pillar 6
  // for why this (not arbitrary URL fetching) is what closes the SSRF risk.
  #webSearch = async (query) => {
    const response = await fetch(`${PROXY_URL}/web-search`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
      body: JSON.stringify({ query }),
    });
    const data = await response.json();
    if (!response.ok) throw new Error(data.error || 'Web search failed.');
    return data;
  };

  #askSkippy = async (text) => {
    // Steel Rain uninterruptible until standdown — user's explicit, on-the-
    // record 2026-07-25 call: "Steel Rain/emergency mode trumps everything
    // until a standdown is issued... NOTHING had better be slowing it down."
    // Speed is Steel Rain/Focus's actual safety property (see CLAUDE.md), so
    // a stray roster mention or mode phrase barging in and killing the race
    // defeats the entire point. Suppress EVERY new utterance here — roster
    // matching, mode switches, ordinary follow-ups, all of it — while a
    // tactical/focus turn is in flight, all the way through it finishing
    // speech (see the onComplete passed to #speak below), not just through
    // the network call. The one exception: an emergency-management phrase
    // for an ALREADY-active emergency must still get through even mid-race —
    // a genuine second emergency is exactly the kind of thing that should
    // interrupt, and this can't just rely on #tryHandleEmergencyPhrase's own
    // voice-path bypass, since typed input skips that gate and calls
    // #askSkippy directly (see #sendTextMessage). A brand-new emergency
    // trigger (the Panic button/long-press) is unaffected regardless — that
    // fires #triggerEmergencyDispatch directly and never calls #askSkippy.
    if (this.steelRainInFlight) {
      const lowerNew = text.toLowerCase();
      const isEmergencyManagement =
        this.emergencyActive &&
        !this.guestMode &&
        (STAND_DOWN_PHRASES.some((p) => lowerNew.includes(p)) ||
          OPEN_COMMS_PHRASES.some((p) => lowerNew.includes(p)) ||
          GO_DARK_PHRASES.some((p) => lowerNew.includes(p)));
      if (!isEmergencyManagement) {
        console.log('[Skippy] Steel Rain in flight — suppressing barge-in utterance:', text);
        return;
      }
    }
    this.#stopSpeaking();
    this.currentAbortController?.abort();
    this.currentAbortController = new AbortController();
    const { signal } = this.currentAbortController;
    const mySeq = ++this.requestSeq;
    // "Skippy Eyes" — snapshot now, not read live later, so a mid-flight
    // #clearPendingImage (e.g. the user hits Remove while this request is
    // still in flight) can't yank the image out from under an already-sent
    // request. Only actually used/cleared in the real /respond turn below —
    // every early-return branch above that (note retrieval, workspace
    // create, etc.) deliberately leaves it untouched and still staged.
    const attachedImage = this.pendingImage;

    const lowerText = text.toLowerCase();
    if (NOTE_RETRIEVAL_PHRASES.some((phrase) => lowerText.includes(phrase))) {
      await this.#readBackNotes(text, mySeq);
      return;
    }

    // ── Workspace create (voice, two-step) ───────────────────────────────────
    // Step 1: trigger heard — ask for the name.
    if (
      !this.guestMode &&
      !this.pendingWorkspaceCreate &&
      WORKSPACE_CREATE_PHRASES.some((phrase) => lowerText.includes(phrase))
    ) {
      this.pendingWorkspaceCreate = true;
      const prompt = WORKSPACE_NAME_PROMPT_REPLIES[Math.floor(Math.random() * WORKSPACE_NAME_PROMPT_REPLIES.length)];
      this.#recordTurn(text, prompt);
      this.#render();
      this.#speak(prompt);
      return;
    }
    // Step 2: next utterance is the workspace name.
    if (!this.guestMode && this.pendingWorkspaceCreate) {
      this.pendingWorkspaceCreate = false;
      const name = text.trim();
      if (name) {
        try {
          const id = await this.backendActor.create_workspace(name);
          this.workspaces = await this.backendActor.list_my_workspaces();
          await this.#switchWorkspace(id);
          const ack = `Workspace "${name}" is live, Commander.`;
          this.#recordTurn(text, ack);
          this.#render();
          this.#speak(ack);
        } catch (err) {
          const errMsg = `Couldn't create workspace: ${err.message}`;
          this.#recordTurn(text, errMsg);
          this.#render();
        }
      }
      return;
    }

    // ── Roster add (voice, three-step) ───────────────────────────────────────
    // Step 1: trigger heard — ask for name.
    if (
      !this.guestMode &&
      !this.pendingRosterStep &&
      ROSTER_ADD_PHRASES.some((phrase) => lowerText.includes(phrase))
    ) {
      this.pendingRosterStep = 'name';
      const prompt = ROSTER_NAME_PROMPT_REPLIES[Math.floor(Math.random() * ROSTER_NAME_PROMPT_REPLIES.length)];
      this.#recordTurn(text, prompt);
      this.#render();
      this.#speak(prompt);
      return;
    }
    // Step 2: name captured — ask for trigger phrase.
    if (!this.guestMode && this.pendingRosterStep === 'name') {
      this.pendingRosterName = text.trim();
      this.pendingRosterStep = 'trigger';
      const fn = ROSTER_TRIGGER_PROMPT_REPLIES[Math.floor(Math.random() * ROSTER_TRIGGER_PROMPT_REPLIES.length)];
      const prompt = fn(this.pendingRosterName);
      this.#recordTurn(text, prompt);
      this.#render();
      this.#speak(prompt);
      return;
    }
    // Step 3: trigger phrase captured — save profile.
    if (!this.guestMode && this.pendingRosterStep === 'trigger') {
      const name = this.pendingRosterName;
      const triggerPhrase = text.trim().toLowerCase();
      this.pendingRosterStep = null;
      this.pendingRosterName = null;
      let ack;
      try {
        await this.backendActor.add_roster_profile(name, triggerPhrase, [], []);
        this.rosterProfiles = await this.backendActor.list_my_roster_profiles();
        ack = `${name} is on the roster. Trigger: "${triggerPhrase}". Add role and notes in the panel if needed.`;
      } catch (err) {
        ack = `Couldn't save that to the roster: ${extractCanisterTrapMessage(err)}`;
      }
      this.#recordTurn(text, ack);
      this.#render();
      this.#speak(ack);
      return;
    }

    // ── Roster clear (voice, one-step) ───────────────────────────────────────
    // "it's the Commander" / "just me now" — dismisses the active roster profile.
    if (!this.guestMode && this.activeRosterProfile && ROSTER_CLEAR_PHRASES.some((p) => lowerText.includes(p))) {
      const name = this.activeRosterProfile.name;
      this.activeRosterProfile = null;
      const ack = `Copy — ${name} is off deck. Back to just you, Commander.`;
      this.#recordTurn(text, ack);
      this.#render();
      this.#speak(ack);
      return;
    }

    // ── Workspace open/switch (voice, one-step) ───────────────────────────────
    // "open workspace Alpha" / "switch to project Garage Build" — fuzzy-match
    // the remainder against active workspace names (case-insensitive substring).
    const openMatch = WORKSPACE_OPEN_PHRASES.find((phrase) => lowerText.includes(phrase));
    if (!this.guestMode && openMatch) {
      const remainder = lowerText.slice(lowerText.indexOf(openMatch) + openMatch.length).replace(FILLER_WORDS_PATTERN, '').trim();
      const target = this.workspaces.find(
        (w) => 'Active' in w.status && w.name.toLowerCase().includes(remainder) && remainder.length > 0,
      );
      if (target) {
        await this.#switchWorkspace(target.id);
        const ack = `Switched to "${target.name}".`;
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
      } else {
        const names = this.workspaces.filter((w) => 'Active' in w.status).map((w) => w.name).join(', ');
        const notFound = remainder
          ? `Can't find a workspace matching "${remainder}". Active workspaces: ${names || 'none'}.`
          : `Which workspace? Active: ${names || 'none'}.`;
        this.#recordTurn(text, notFound);
        this.#render();
        this.#speak(notFound);
      }
      return;
    }

    if (!this.guestMode && GUEST_MODE_TRIGGER_PHRASES.some((phrase) => lowerText.includes(phrase))) {
      this.#enableGuestMode(text);
      return;
    }

    if (!this.guestMode && SUPER_BRAIN_LOCK_PHRASES.some((phrase) => lowerText.includes(phrase))) {
      this.#setSuperBrainLock(true, text);
      return;
    }
    if (!this.guestMode && SUPER_BRAIN_UNLOCK_PHRASES.some((phrase) => lowerText.includes(phrase))) {
      this.#setSuperBrainLock(false, text);
      return;
    }

    // Pillar 19's Course Correction loop only ever retunes the
    // authenticated owner's own EvolutionProfile (the cached session
    // identity, regardless of who's physically talking) — a guest's
    // complaint permanently softening the Commander's persona for every
    // future session would be an unwanted side effect, so this is gated off
    // during Guest Mode same as every other persistent-state-changing action.
    if (!this.guestMode && COURSE_CORRECTION_PHRASES.some((phrase) => lowerText.includes(phrase))) {
      this.#applyCourseCorrection(text);
      return;
    }

    // Pillar 23 phase 2 — compose session, step 3: a draft already exists
    // and Skippy is waiting for a send confirmation, a cancel, or (anything
    // else) a revision instruction. Checked first among the email states
    // since it's the most "active" one. Real intent is always intercepted
    // here — it never falls through to the general LLM, which is exactly
    // what produced the false "Done" claim live-tested 2026-07-14 (see
    // CLAUDE.md's Contacts pillar notes).
    if (!this.guestMode && this.pendingEmailDraft) {
      const isCancel = ['cancel', 'nevermind', 'never mind', 'forget it', 'scrap it', "don't send"].some(
        (word) => lowerText.includes(word),
      );
      const draft = this.pendingEmailDraft;

      if (isCancel) {
        this.pendingEmailDraft = null;
        this.pendingEmailContact = null;
        const ack = 'Scrapped it, Commander — say the word whenever you want to try again.';
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
        return;
      }

      const hasSendConfirmation = EMAIL_SEND_CONFIRMATION_PHRASES.some((phrase) => lowerText.includes(phrase));
      if (hasSendConfirmation) {
        this.pendingEmailDraft = null;
        this.pendingEmailContact = null;
        const gmailUrl = buildGmailComposeUrl({ to: draft.contact.email, subject: draft.subject, body: draft.body });
        // A voice/SpeechRecognition event isn't a real user gesture as far as
        // the browser's popup blocker is concerned, so this frequently gets
        // silently blocked (window.open returns null/undefined rather than
        // throwing) — confirmed live 2026-07-15: Skippy was claiming "Done"
        // while no tab actually opened. Only claim success if a window
        // handle actually came back; otherwise arm pendingGmailLink so a
        // real on-screen click (a genuine gesture) can open it instead.
        const opened = window.open(gmailUrl, '_blank', 'noopener');
        let ack;
        if (opened) {
          ack =
            `Done — popped it open in Gmail addressed to ${draft.contact.name}. Give it a look and hit ` +
            'send yourself whenever you\'re happy with it, Commander.';
        } else {
          this.pendingGmailLink = { url: gmailUrl, contactName: draft.contact.name };
          ack =
            `Drafted and ready, Commander — your browser blocked me from popping it open on voice alone. ` +
            'Tap the "Open in Gmail" button on screen and it\'ll pull right up.';
        }
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
        return;
      }

      // Anything else is a revision instruction, not a normal chat message.
      this.statusMessage = 'Skippy is revising the draft...';
      this.#render();
      try {
        const revised = await this.#requestEmailDraft({
          recipientName: draft.contact.name,
          previousDraft: { subject: draft.subject, body: draft.body },
          revisionInstruction: text,
        });
        this.statusMessage = '';
        this.pendingEmailDraft = { contact: draft.contact, subject: revised.subject, body: revised.body };
        const ack =
          `Updated it — subject "${revised.subject}." It now reads: "${revised.body}" Good to go, or more changes?`;
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
      } catch (err) {
        this.statusMessage = '';
        // Keep the existing draft armed so a hiccup doesn't lose their
        // work — an honest failure, not a fake "updated it."
        const ack = "Hit a snag revising that, Commander — still got your last draft. Try the change again?";
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
      }
      return;
    }

    // Pillar 23 (Contacts) — voice email-recipient resolution, step 2:
    // waiting for the user to pick between 2+ candidates listed below.
    // Gated off in Guest Mode same as Roster-add/Course Correction — a
    // guest has no business triggering an email to someone in the owner's
    // (possibly private) contact list.
    if (!this.guestMode && this.pendingContactDisambiguation) {
      const { candidates } = this.pendingContactDisambiguation;
      this.pendingContactDisambiguation = null;
      const picked = candidates.find((c) => lowerText.includes(c.name.toLowerCase()));
      if (!picked) {
        const ack = "Didn't catch which one, Commander — say the name again, or just tell me who to email.";
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
        return;
      }
      this.pendingEmailContact = picked;
      const ack = `Got it — ${picked.name} at ${picked.email}. What would you like the email to say?`;
      this.#recordTurn(text, ack);
      this.#render();
      this.#speak(ack);
      return;
    }

    // Pillar 23 phase 2 — compose session, step 2: contact resolved, Skippy
    // is waiting for the user to dictate what the email should say.
    if (!this.guestMode && this.pendingEmailContact) {
      const contact = this.pendingEmailContact;
      const isCancel = ['cancel', 'nevermind', 'never mind', 'forget it'].some((word) => lowerText.includes(word));
      if (isCancel) {
        this.pendingEmailContact = null;
        const ack = 'No problem, Commander — scrapped that one.';
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
        return;
      }
      this.statusMessage = 'Skippy is drafting the email...';
      this.#render();
      try {
        const drafted = await this.#requestEmailDraft({ recipientName: contact.name, dictatedContent: text });
        this.statusMessage = '';
        this.pendingEmailContact = null;
        this.pendingEmailDraft = { contact, subject: drafted.subject, body: drafted.body };
        const ack =
          `Here's what I've got — subject "${drafted.subject}." It reads: "${drafted.body}" Sound good, or want changes?`;
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
      } catch (err) {
        this.statusMessage = '';
        // Keep pendingEmailContact armed so they can just redictate.
        const ack = 'Hit a snag drafting that, Commander — mind saying it again?';
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
      }
      return;
    }

    // Pillar 23 phase 2 — answer to "who's the email to?" (armed by the
    // generic start-trigger below when no recipient was given inline).
    if (!this.guestMode && this.pendingEmailRecipientPrompt) {
      this.pendingEmailRecipientPrompt = false;
      const query = cleanRecipientQuery(text.trim());
      if (!query) {
        this.pendingEmailRecipientPrompt = true; // give them another shot
        const ack = "Didn't catch a name there, Commander — who's this going to?";
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
        return;
      }
      this.#resolveEmailRecipient(query, text);
      return;
    }

    // Step 1: trigger heard ("email the plumber", "send an email to my
    // wife") — resolve to zero/one/many contacts. Never dictated raw
    // addresses; those only ever get typed into the Contacts form.
    const emailRecipientQuery = !this.guestMode ? extractEmailRecipientQuery(text) : null;
    if (emailRecipientQuery) {
      this.#resolveEmailRecipient(emailRecipientQuery, text);
      return;
    }

    // Pillar 23 phase 2 — generic "start an email" trigger with no
    // recipient given inline (see hasGenericEmailComposeIntent above).
    if (!this.guestMode && hasGenericEmailComposeIntent(text)) {
      this.pendingEmailRecipientPrompt = true;
      const ack = "Sure thing, Commander. Who's the email to?";
      this.#recordTurn(text, ack);
      this.#render();
      this.#speak(ack);
      return;
    }

    // Set when the user explicitly declines a pending karaoke offer (see
    // below) — folded into the /respond system prompt as a one-shot framing
    // instruction so Skippy reacts with disappointment about not getting to
    // sing, then still answers whatever the user actually asked, instead of
    // silently dropping the topic.
    let karaokeDeclined = false;

    // Book-canon "Karaoke" moment (Skippy's hobby in the Expeditionary Force
    // novels) — default mode only, same persona-fit reasoning as the
    // Musical Outburst protocol (professional forbids jokes, tactical
    // forbids fluff, neither fits hamming up a song). A two-step offer/
    // confirm dance, same shape as the Steel Rain web-search permission ask:
    // mentioning karaoke gets an excited, deterministic ack (no LLM call —
    // Karaoke trigger detected — arm pendingKaraokeOffer and fire a dedicated
    // /karaoke-offer call (not /respond) so Skippy improvises an excited ask
    // rather than treating "karaoke time" as a directive to perform immediately.
    if (
      this.operationalMode === 'default' &&
      !this.pendingKaraokeOffer &&
      KARAOKE_TRIGGER_PHRASES.some((phrase) => lowerText.includes(phrase))
    ) {
      this.pendingKaraokeOffer = true;
      // "about X" phrasing wins if present; otherwise fall back to a
      // style-implying trigger word ("rock out") as the theme rather than
      // discarding it — see GENRE_KARAOKE_TRIGGER_PHRASES above.
      this.pendingKaraokeTopic =
        extractKaraokeTopic(text) || GENRE_KARAOKE_TRIGGER_PHRASES.find((phrase) => lowerText.includes(phrase));
      this.statusMessage = "Skippy is revving up...";
      this.#render();
      let offerReply;
      try {
        const offerRes = await fetch(`${PROXY_URL}/karaoke-offer`, {
          method: 'POST',
          headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
          body: JSON.stringify({ mode, evolutionProfile: this.evolutionProfile }),
          signal: this.currentAbortController.signal,
        });
        const offerData = offerRes.ok ? await offerRes.json() : null;
        offerReply = offerData?.offer || KARAOKE_OFFER_REPLIES[Math.floor(Math.random() * KARAOKE_OFFER_REPLIES.length)];
      } catch {
        offerReply = KARAOKE_OFFER_REPLIES[Math.floor(Math.random() * KARAOKE_OFFER_REPLIES.length)];
      }
      this.statusMessage = '';
      this.#recordTurn(text, offerReply);
      this.#render();
      this.#speak(offerReply);
      return;
    }
    if (this.pendingKaraokeOffer) {
      const hasAffirmation = AFFIRMATION_PHRASES.some((phrase) => lowerText.includes(phrase));
      let remainder = lowerText;
      AFFIRMATION_PHRASES.forEach((phrase) => {
        remainder = remainder.split(phrase).join('');
      });
      // Confirmed live 2026-06-24 (real console-log data, see CLAUDE.md
      // Pillar 18): repeating the trigger phrase itself ("karaoke" again)
      // instead of a clean "yes" was by far the most common real confirm
      // attempt, and previously just reset the offer with no performance —
      // a frustrating loop since the user's *actual* intent was clearly to
      // perform. Treating a repeated trigger-phrase mention as an implicit
      // "yes, do it" is the natural reading, not a second fresh offer.
      // An explicit decline ("no, not karaoke, check the weather") must still
      // win even though it mentions the trigger word — don't let the
      // repeated-trigger shortcut above override a real "no."
      // Whole words: "now", "know", "nothing" and "notice" are not a no (2026-10-08 - "now" alone
      // turned any sentence containing it into a decline).
      const isDecline = /\b(no|nope|not|don't|dont|cancel|stop|nevermind|never mind)\b/.test(lowerText);
      const repeatedTrigger = !isDecline && KARAOKE_TRIGGER_PHRASES.some((phrase) => lowerText.includes(phrase));
      this.pendingKaraokeOffer = false; // any response resolves the offer, yes or no
      // "Yes Skippy go" is a clean yes, but on a phone it often arrives with a few stray words
      // stuck to it - the tail of his own offer, picked up by the mic (the self-echo check is off
      // while an offer is pending, on purpose). So a yes with no "no" in it and only a few words
      // left over still counts (Sean, 2026-10-08), not just a yes with nothing left over at all.
      const leftoverWords = remainder.replace(FILLER_WORDS_PATTERN, ' ').replace(/[^a-z0-9' ]/gi, ' ').split(/\s+/).filter(Boolean);
      const yesWithStrayWords = hasAffirmation && !isDecline && leftoverWords.length <= 4;
      if ((hasAffirmation && isTrivialRemainder(remainder)) || yesWithStrayWords || repeatedTrigger) {
        // A topic given on the confirm turn itself ("yes, about the rain")
        // overrides one given on the original trigger, since it's more
        // recent. If the confirm itself was a style-implying trigger phrase
        // ("rock out Skippy" as the answer to the offer), use that as the
        // theme too rather than silently discarding it — see
        // GENRE_KARAOKE_TRIGGER_PHRASES above.
        const topic =
          extractKaraokeTopic(text) ||
          this.pendingKaraokeTopic ||
          GENRE_KARAOKE_TRIGGER_PHRASES.find((phrase) => lowerText.includes(phrase));
        this.pendingKaraokeTopic = null;
        await this.#performKaraoke(text, topic);
        return;
      }
      this.pendingKaraokeTopic = null;
      if (isDecline) {
        karaokeDeclined = true;
      }
      // Not an affirmation — offer's cleared, fall through and handle this
      // as a normal message instead.
    }

    // "Tactical Roster" — persona/addressing only. Switching who Skippy is
    // addressing never touches this.guestMode or anything it gates; a
    // matched profile only ever changes prompt framing (see rosterContext
    // in the /respond call below).
    const matchedRoster = this.rosterProfiles.find((p) => lowerText.includes(p.trigger_phrase));
    if (matchedRoster) {
      this.activeRosterProfile = matchedRoster;
      const remainder = lowerText.replace(matchedRoster.trigger_phrase, '');
      if (isTrivialRemainder(remainder)) {
        const ack = `Noted. I'm now speaking with ${matchedRoster.name}.`;
        this.#recordTurn(text, ack);
        this.#render();
        this.#speak(ack);
        return;
      }
      // Has more attached (e.g. "Skippy, it's Lisa, what's our ETA?") —
      // fall through and answer it normally with the new context active.
    }

    const isPublicDemo = CIVILIAN_BRIEFING_PHRASES.some((phrase) => lowerText.includes(phrase));

    const courierContent = !this.guestMode ? extractCourierContent(lowerText, text) : null;
    if (courierContent !== null) {
      await this.#queueCourierMessage(text, courierContent, mySeq);
      return;
    }

    // Pillar 12 — only meaningful while an emergency is actually active.
    // Guest mode cannot stand down an emergency — that action requires the owner.
    if (this.emergencyActive && !this.guestMode) {
      if (STAND_DOWN_PHRASES.some((phrase) => lowerText.includes(phrase))) {
        this.#standDownEmergency(text);
        return;
      }
      if (OPEN_COMMS_PHRASES.some((phrase) => lowerText.includes(phrase))) {
        this.#openComms(text);
        return;
      }
      if (GO_DARK_PHRASES.some((phrase) => lowerText.includes(phrase))) {
        this.#goDark(text);
        return;
      }
    }

    this.statusMessage = 'Skippy is thinking...';

    const { mode, brain, ack } = this.#detectModeAndBrain(text);
    this.operationalMode = mode;

    if (ack) {
      // Bare trigger phrase, nothing else attached — skip OpenRouter
      // entirely rather than have Skippy ramble asking what you want.
      this.lastBrain = '';
      this.lastModel = '';
      this.statusMessage = '';
      this.#recordTurn(text, ack);
      this.#render();
      this.#speak(ack);
      return;
    }

    // Arms suppression (see the top of this function) from here on — a bare
    // ack above never reaches this point, since there's no real exchange to
    // protect. Cleared on every exit below: the two early-return error paths
    // clear it immediately, and the success path clears it only once #speak
    // finishes actually saying the reply (its onComplete callback), matching
    // the 2026-08-18 decision that suppression covers speaking the answer,
    // not just the network round trip.
    const isSteelRainTurn = mode === 'tactical' || mode === 'focus';
    if (isSteelRainTurn) this.steelRainInFlight = true;

    this.#render();

    // Pillar 6 — RAG retrieval + web search happen here, before the single
    // /respond call, so the LLM always gets its context (or the Dumbass
    // Loop's permission-ask) in one round trip with one visible status, not
    // a second hidden network hop the user can't see.
    let ragContext = [];
    let memoryContext = [];
    let memoryAsked = false; // he was asked to remember something, and the search really ran
    let webContext = null;
    let ragMiss = false;
    let effectiveText = text;

    const isWebOverride = WEB_OVERRIDE_PHRASES.some((phrase) => lowerText.includes(phrase));
    // Require the message to be JUST an affirmation (plus filler words), not
    // merely *contain* one of the words anywhere — confirmed live 2026-06-21:
    // a genuinely new follow-up question ("yes where did you get that
    // information...") got silently swallowed and replaced with the stale
    // pending query just because it happened to contain the word "yes," so
    // the user's actual question was never even seen by the model. Strip
    // every affirmation phrase out of the text and require what's left
    // (after also stripping filler words) to be empty.
    const hasAffirmationPhrase = AFFIRMATION_PHRASES.some((phrase) =>
      lowerText.includes(phrase),
    );
    let affirmationRemainder = lowerText;
    AFFIRMATION_PHRASES.forEach((phrase) => {
      affirmationRemainder = affirmationRemainder.split(phrase).join('');
    });
    const isAffirmation =
      Boolean(this.pendingWebSearchQuery) &&
      hasAffirmationPhrase &&
      isTrivialRemainder(affirmationRemainder);

    if (isAffirmation) {
      // The user is saying "yes" to the *previous* turn's permission ask —
      // search for the original question, not for the bare word "yes".
      effectiveText = this.pendingWebSearchQuery;
      this.pendingWebSearchQuery = null;
      try {
        webContext = await this.#webSearch(effectiveText);
      } catch (err) {
        console.error('[Skippy] web search failed:', err);
      }
    } else if (isWebOverride) {
      // Direct override — skips RAG-miss detection and the permission dance
      // entirely, in any mode.
      this.pendingWebSearchQuery = null;
      try {
        webContext = await this.#webSearch(text);
      } catch (err) {
        console.error('[Skippy] web search failed:', err);
      }
    } else {
      this.pendingWebSearchQuery = null; // any other new utterance clears a stale pending ask
      try {
        const [embedding] = await this.#embed([text]);
        const queryStems = extractKeywordStems(text);
        // Two independent, complementary retrieval paths, run in parallel:
        // semantic similarity (small, bounded payload regardless of corpus
        // size — search_similar_chunks always returns at most TOP_K) and
        // literal keyword/stem matching (done server-side in
        // search_manuals_by_keyword so it scales to real document sizes —
        // see CLAUDE.md's Phase 5.6 entry on why this isn't done by fetching
        // a huge slice and scanning it here instead).
        // Require at least 2 stems before even trying the keyword path —
        // confirmed live 2026-06-21: a single short, common word ("date")
        // extracted from "what's the date" still matched 15 unrelated
        // sections in a real ~500-page manual (it appears constantly as a
        // form-field label), because the backend's all-stems-must-co-occur
        // fix degenerates to a plain single-word substring match when there's
        // only one stem — exactly the false-positive failure mode that fix
        // was meant to close. The keyword path's whole premise (an exact,
        // distinctive multi-word technical term, e.g. "Flintlock Protocol")
        // inherently needs 2+ co-occurring words to mean anything; a lone
        // common word matching somewhere in a large corpus is not signal.
        // Recall runs alongside the manual search, so it adds no waiting. Skipped when speed is
        // the point, and when someone else is being addressed: these are the user's own
        // conversations. A failure just means no memories this turn.
        const minScore =
          mode === 'tactical' || mode === 'focus' || this.activeRosterProfile ? null : recallThreshold(text);
        const [scored, keywordHits, recalled] = await Promise.all([
          this.backendActor.search_similar_chunks(embedding, TOP_K),
          queryStems.length > 1
            ? this.backendActor.search_manuals_by_keyword(queryStems)
            : Promise.resolve([]),
          minScore === null
            ? Promise.resolve([])
            : this.backendActor.search_memories(embedding, RECALL_TOP_K, minScore, [this.activeWorkspaceId]).catch((err) => {
                console.error('[Skippy recall] search failed:', err);
                return null;
              }),
        ]);
        memoryAsked = minScore !== null && recalled !== null && isRecallQuestion(text);
        memoryContext = (recalled || []).map((m) => ({
          date: new Date(Number(m.timestamp / 1_000_000n)).toDateString(),
          userText: m.user_text.slice(0, 500),
          reply: stripTone(m.reply).slice(0, 500),
        }));
        console.log('[Skippy recall]', minScore, JSON.stringify((recalled || []).map((m) => m.score.toFixed(2))));
        // Stringified rather than passed as a live object — DevTools collapses
        // object/array args into clickable "{...}" refs that don't survive a
        // plain-text copy-paste out of the console, which lost the actual score
        // data during this session's testing.
        console.log(
          '[Skippy RAG] semantic matches:',
          JSON.stringify(scored.map((s) => ({ score: s.score, title: s.section.title }))),
        );
        console.log(
          '[Skippy RAG] keyword hits:',
          JSON.stringify(keywordHits.map((s) => s.title)),
        );
        console.log('[Skippy RAG] query stems:', JSON.stringify(queryStems));

        const merged = [];
        const seenIds = new Set();
        for (const s of scored) {
          if (s.score >= SIMILARITY_THRESHOLD && !seenIds.has(s.section.id)) {
            merged.push(s.section);
            seenIds.add(s.section.id);
          }
        }
        for (const section of keywordHits) {
          if (!seenIds.has(section.id) && merged.length < TOP_K) {
            merged.push(section);
            seenIds.add(section.id);
          }
        }
        const goodMatches = merged.slice(0, TOP_K);
        if (goodMatches.length > 0) {
          ragContext = goodMatches.map((section) => ({
            manual_name: section.manual_name,
            title: section.title,
            content: section.content,
          }));
        } else {
          ragMiss = true;
          if (mode === 'tactical' || mode === 'focus') {
            // Steel Rain + Focus: instantly fire web search, zero confirmation,
            // zero permission dance. Focus differs from Steel Rain only in that
            // it never unlocks advanced functions (Emergency Panic etc.) —
            // the response behavior is identical.
            try {
              webContext = await this.#webSearch(text);
            } catch (err) {
              console.error('[Skippy] web search failed:', err);
            }
          }
          // Default/professional: webContext stays null here — the
          // conditional system-prompt block (server.js) makes Skippy mock
          // and ask permission instead of guessing.
        }
      } catch (err) {
        console.error('[Skippy] RAG search failed, treating as a miss:', err);
        ragMiss = true;
        if (mode === 'tactical' || mode === 'focus') {
          try {
            webContext = await this.#webSearch(text);
          } catch (webErr) {
            console.error('[Skippy] web search failed:', webErr);
          }
        }
      }
    }

    // Pillar 25 (What Skippy Knows) — split into standing context (always
    // sent) vs. due follow-ups (past their follow_up_at). A due follow-up is
    // cleared right after this turn (fire-and-forget, not awaited — the
    // reply shouldn't wait on it) so it surfaces as a one-time nudge instead
    // of nagging on every subsequent turn.
    const nowNs = BigInt(Date.now()) * 1_000_000n;
    const knownFactsContext = this.knownFacts.map((f) => ({
      fact: f.fact,
      dueFollowUp: Boolean(f.follow_up_at?.[0]) && f.follow_up_at[0] <= nowNs,
    }));
    const dueFacts = this.knownFacts.filter((f) => Boolean(f.follow_up_at?.[0]) && f.follow_up_at[0] <= nowNs);
    for (const f of dueFacts) {
      this.backendActor
        .update_known_fact(f.id, f.fact, f.category, [])
        .then(() => {
          const local = this.knownFacts.find((k) => k.id === f.id);
          if (local) local.follow_up_at = [];
        })
        .catch((err) => console.error('[Skippy] failed to clear surfaced follow-up:', err));
    }

    try {
      const response = await fetch(`${PROXY_URL}/respond`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'X-Skippy-Session': this.sessionToken,
        },
        body: JSON.stringify({
          text: effectiveText,
          // "Skippy Eyes" — only present when a photo is actually staged;
          // every text-only turn's body is byte-identical to before this
          // feature existed. See #compressImageToDataUrl for why this is
          // already a resized/compressed JPEG data: URL, not a raw file.
          ...(attachedImage ? { imageDataUrl: attachedImage.dataUrl } : {}),
          // Async Janitor: contextHistory, not history — this is the copy
          // that gets stale/verbose entries swapped for dense compressed
          // ones in the background, so the model doesn't imitate its own
          // rambling turn after turn. The on-screen transcript (this.history)
          // is a different array and is never sent here. `compressed` tells
          // the proxy which entries to pull out of the normal turn sequence
          // and fold into a separate context note (see server.js) rather
          // than send as a fake assistant turn.
          history: this.contextHistory.map(({ role, content, compressed }) => ({
            role,
            content,
            compressed: !!compressed,
          })),
          mode,
          brain,
          ragContext,
          memoryContext,
          memoryAsked,
          webContext,
          ragMiss: ragMiss && !webContext,
          karaokeDeclined,
          // Pillar 10 extension (Phase 5.6.1) — pinned per-workspace context,
          // prepended server-side so it doesn't slide out of the rolling
          // history window during a long session.
          scratchpad: this.#activeWorkspace()?.scratchpad?.[0] || '',
          publicDemo: isPublicDemo,
          // "Tactical Roster" (Pillar 16) — addressing/framing only, never a
          // permission signal. Guest Mode's restrictions (already enforced
          // client-side by what UI is hidden, and independent of this field)
          // stay exactly as they were regardless of who's being addressed.
          rosterContext: this.activeRosterProfile
            ? (() => {
                // Always pull the current profile from rosterProfiles so edits
                // made after activation are reflected without re-triggering the phrase.
                const fresh = this.rosterProfiles.find(
                  (p) => p.trigger_phrase === this.activeRosterProfile.trigger_phrase,
                ) ?? this.activeRosterProfile;
                // server.js expects plain strings here, not Candid opt arrays —
                // unwrap role/notes from [] / [value] before sending.
                return { name: fresh.name, role: fresh.role?.[0] ?? '', notes: fresh.notes?.[0] ?? '' };
              })()
            : null,
          // Pillar 19 — calibrated personality weights, evolved over time by
          // the Critic Loop and Course Correction feedback loop. Always a
          // real object (the canister returns documented defaults, never
          // null), so there's always something genuine to inject.
          evolutionProfile: this.evolutionProfile,
          // On-device speaker recognition (persona/tone signal only — see
          // voiceId.js). `null` whenever nothing's enrolled/running yet, so
          // server.js's instruction block only ever fires once this is
          // actually set up; never affects access, only framing.
          recognizedSpeaker: this.#currentSpeakerTag(),
          // Book-canon trait (Pillar 12/Pillar 18 persona pass): Skippy's
          // sarcasm drops entirely during genuine danger — server.js turns
          // this into an unconditional sincerity override, regardless of
          // mode/brain/evolution weights.
          emergencyActive: this.emergencyActive,
          // "If a brain technically works but isn't running at its normal speed today, let me
          // skip it" — user request 2026-07-09, extended to Heavy Hitter 2026-07-16. Sent as
          // both tiers' lists together (server.js ignores whichever tier isn't relevant for a
          // given brain/mode) rather than just the currently-requested tier's list, since an
          // everyday-tier request can escalate into running Heavy Hitter peers server-side and
          // those should respect Heavy Hitter's own deselections too. Sticky client-side state,
          // sent fresh each turn since /respond has no session memory of its own.
          disabledPeers: { everyday: this.disabledEverydayPeers, heavy_hitter: this.disabledHeavyHitterPeers },
          // Pillar 25 (What Skippy Knows) — see computation above.
          knownFactsContext,
        }),
        signal,
      });
      if (mySeq !== this.requestSeq) {
        if (isSteelRainTurn) this.steelRainInFlight = false;
        return; // superseded by a newer utterance
      }

      // Check ok BEFORE parsing — a non-200 response (proxy crash page, CDN/
      // gateway error, stale service-worker fallback) isn't guaranteed to be
      // JSON, and calling response.json() first would throw a raw parse error
      // here instead of surfacing whatever the real problem was.
      if (!response.ok) {
        if (isSteelRainTurn) this.steelRainInFlight = false;
        let errorText = 'Skippy had nothing to say.';
        try {
          const data = await response.json();
          errorText = data.error || errorText;
        } catch {
          errorText = (await response.text().catch(() => '')) || errorText;
        }
        this.statusMessage = errorText;
        this.#render();
        return;
      }

      const data = await response.json();
      // Clear the stale voice score so the next turn starts fresh — prevents
      // a Commander reading from this turn bleeding into Lisa's next turn.
      this.lastSpeakerScore = null;

      // This reply was Skippy mocking + asking permission (Dumbass Loop),
      // not an actual answer — remember the original question so a "yes"
      // next turn searches for *that*.
      if (ragMiss && !webContext && mode !== 'tactical') {
        this.pendingWebSearchQuery = effectiveText;
      }

      this.lastBrain = data.brain || '';
      this.lastModel = data.model || '';
      this.onPaidTier = !!data.paidTier;
      // The grid always displays whichever peer list actually answered, which on a
      // brainDowngrade (everyday -> Heavy Hitter escalation) is Heavy Hitter's peers even
      // though data.brain still literally says 'everyday' (the tier originally requested, not
      // the one that ended up serving the reply). Tracked separately from lastBrain so the
      // Skip/Enable column and #togglePeer target the tier that's genuinely on screen.
      if (data.brainTiers) {
        this.brainTiers = data.brainTiers;
        this.brainTiersTier = data.brainDowngrade ? 'heavy_hitter' : this.lastBrain;
      }
      if (data.tierIndex !== undefined) this.tierIndex = data.tierIndex;
      this.statusMessage = '';

      // Brain downgrade: only announce once when the family actually transitions
      // from Dolphin → backup. Don't repeat the quip on every subsequent request
      // that happens to still be on the backup brain.
      const newFamily = data.brainDowngrade ? 'other' : 'dolphin';
      if (data.brainDowngrade && this.brainFamily !== 'other') {
        const quip = BRAIN_DOWNGRADE_QUIPS[Math.floor(Math.random() * BRAIN_DOWNGRADE_QUIPS.length)];
        this.#recordTurn('', quip);
        // Economy voice only — this is a system notification, not Skippy's reply.
        // No ElevenLabs characters burned on a housekeeping announcement.
        this.#speakEconomy(quip);
        await new Promise(r => setTimeout(r, 0));
      }
      this.brainFamily = newFamily;

      // Record what was actually said ("yes"), not effectiveText (the
      // substituted original question sent to OpenRouter) — confirmed live
      // 2026-06-21: recording effectiveText here made a real "yes" silently
      // vanish from the visible transcript, replaced by the original
      // question reappearing, which reads exactly like the "yes" was
      // dropped/ignored even though it worked correctly. The reply already
      // answers the real topic regardless of which text it's paired with.
      this.#recordTurn(text, data.reply, attachedImage ? { userImageDataUrl: attachedImage.dataUrl } : undefined);
      // Only clear on a confirmed successful send — a failure below leaves
      // the image staged so the user can just retry Send without having to
      // re-pick the photo (see #clearPendingImage's other call sites).
      if (attachedImage) this.pendingImage = null;
      this.#render();
      this.#speak(
        data.reply,
        isSteelRainTurn ? () => { this.steelRainInFlight = false; } : null,
      );
    } catch (err) {
      if (isSteelRainTurn) this.steelRainInFlight = false;
      if (err.name === 'AbortError' || mySeq !== this.requestSeq) return;
      this.statusMessage = `Couldn't reach Skippy's brain (proxy unreachable — ${PROXY_URL}): ${err.message}`;
      this.#render();
    }
  };

  // "Skippy, read back my recent notes" — fetches straight from the
  // canister and speaks the result directly, skipping OpenRouter entirely:
  // the content to read is already fully determined by what's stored, so
  // there's nothing for the LLM to add (same reasoning as the bare-trigger
  // acknowledgment patch above).
  #readBackNotes = async (text, mySeq) => {
    this.statusMessage = 'Fetching your notes...';
    this.#render();

    const sections = await this.backendActor.list_sections_by_manual(NOTES_MANUAL);
    if (mySeq !== this.requestSeq) return; // superseded by a newer utterance

    const recent = sections.slice(-RECENT_NOTES_COUNT).reverse();
    const reply =
      recent.length === 0
        ? "You haven't saved any notes yet, Commander. Shocking, I know."
        : `Here ${recent.length === 1 ? 'is' : 'are'} your ${recent.length} most recent note${recent.length === 1 ? '' : 's'}: ` +
          recent.map((s, i) => `Note ${i + 1}: ${s.content}`).join('. ');

    this.statusMessage = '';
    this.#recordTurn(text, reply);
    this.#render();
    this.#speak(reply);
  };

  // Pillar 7 (Courier Queue) — queues a message for "the other" whitelisted
  // Principal and acknowledges locally, same no-LLM-round-trip philosophy as
  // #readBackNotes/bare-trigger acknowledgments above: there's nothing for
  // the model to add to a mechanical "message queued" confirmation.
  #queueCourierMessage = async (originalText, content, mySeq) => {
    if (!content) {
      const reply = "Tell them what, exactly? You have to actually include a message, genius.";
      this.statusMessage = '';
      this.#recordTurn(originalText, reply);
      this.#render();
      this.#speak(reply);
      return;
    }
    this.statusMessage = 'Queuing message...';
    this.#render();
    const courierId = await this.backendActor.queue_courier_message(content);
    this.#watchCourierMessage(courierId, content);
    if (mySeq !== this.requestSeq) return; // superseded by a newer utterance

    const reply = "Message queued. I'll pass it along the moment they show their face.";
    this.statusMessage = '';
    this.#recordTurn(originalText, reply);
    this.#render();
    this.#speak(reply);
  };

  // Pillar 7 — called right after login, and again on every #courierPoll
  // tick thereafter. Delivers any messages the other whitelisted Principal
  // queued since the last check, injected as Skippy's own turn, then
  // cleared (pop_pending_courier_messages is atomic on the backend side).
  // No LLM call — this is the sender's literal content, not something to
  // paraphrase or react to. Always renders + speaks it through the normal
  // #speak pipeline, same as any other Skippy turn — a real message from
  // the other Principal deserves the standard voice treatment regardless of
  // whether it arrived at login or mid-session (live-tested 2026-07-16: an
  // earlier version stayed silent-text-only on the login path specifically,
  // which read as an inconsistency once polling made mid-session delivery
  // speak — unified to always announce).
  #deliverPendingCourierMessages = async () => {
    const pending = await this.backendActor.pop_pending_courier_messages();
    if (pending.length === 0) return;
    const reply = pending
      .map((m) => `Before I forget — someone wanted me to pass this along: "${m.content}"`)
      .join(' ');
    this.#recordTurn('', reply);
    this.#render();
    this.#speak(reply);
  };

  // Started post-login (#startCourierPolling), cleared on logout. Fixes the
  // 2026-07-16 live-test finding: delivery only happened on the NEXT login,
  // so a Principal who stays logged in for hours never saw a message queued
  // for them without manually logging out and back in. 90s is frequent
  // enough to feel timely without hammering the canister with idle queries.
  // Courier fallback (2026-10-08, Sean: "contact my wife via her Skippy and if that fails send her a
  // text"). A message only reaches the other person when their Skippy is next open. So each one I
  // send is remembered here, and if it is still uncollected a couple of minutes later the proxy
  // pushes its full text to their phone (/courier-fallback, Pushover). It stays queued too, so their
  // Skippy still passes it along. Kept in localStorage so closing the app doesn't lose the watch.
  static #COURIER_WATCH_KEY = 'skippy_courier_watch';
  static #COURIER_FALLBACK_AFTER_MS = 120000;

  #courierWatchList() {
    try {
      const list = JSON.parse(localStorage.getItem(App.#COURIER_WATCH_KEY) || '[]');
      return Array.isArray(list) ? list : [];
    } catch {
      return [];
    }
  }

  #watchCourierMessage = (id, content) => {
    const list = this.#courierWatchList().filter((m) => Date.now() - m.at < 24 * 60 * 60 * 1000);
    list.push({ id: String(id), content, at: Date.now() });
    localStorage.setItem(App.#COURIER_WATCH_KEY, JSON.stringify(list.slice(-20)));
    setTimeout(() => {
      this.#checkCourierWatch().catch((err) => console.error('[Skippy] courier fallback check failed:', err));
    }, App.#COURIER_FALLBACK_AFTER_MS + 5000);
  };

  #checkCourierWatch = async () => {
    if (this.guestMode || !this.backendActor || !this.sessionToken) return;
    const list = this.#courierWatchList();
    const due = list.filter((m) => Date.now() - m.at >= App.#COURIER_FALLBACK_AFTER_MS);
    if (due.length === 0) return;
    // Each message gets one fallback attempt, collected or not - never a repeat push.
    localStorage.setItem(App.#COURIER_WATCH_KEY, JSON.stringify(list.filter((m) => !due.includes(m))));
    const stillWaiting = new Set(
      (await this.backendActor.courier_messages_pending(due.map((m) => BigInt(m.id)))).map(String),
    );
    for (const message of due.filter((m) => stillWaiting.has(m.id))) {
      const response = await fetch(`${PROXY_URL}/courier-fallback`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({ content: message.content }),
      });
      const result = response.ok ? await response.json() : { sent: false, reason: 'push-failed' };
      if (result.sent) {
        const line = "They hadn't picked up your message, so I pushed it to their phone.";
        this.#recordTurn('', line);
        this.#render();
        if (!this.isSpeaking) this.#speak(line);
      } else {
        this.statusMessage =
          result.reason === 'no-phone'
            ? "Your message is still waiting for them — phone alerts for them aren't set up yet."
            : "Your message is still waiting for them — couldn't reach their phone.";
        this.#render();
      }
    }
  };

  #startCourierPolling = () => {
    if (this.#courierPollHandle || this.guestMode) return;
    this.#courierPollHandle = setInterval(() => {
      this.#deliverPendingCourierMessages().catch((err) => {
        console.error('[Skippy] courier poll failed:', err);
      });
      this.#checkCourierWatch().catch((err) => console.error('[Skippy] courier fallback check failed:', err));
    }, 90000);
  };

  #stopCourierPolling = () => {
    if (this.#courierPollHandle) {
      clearInterval(this.#courierPollHandle);
      this.#courierPollHandle = null;
    }
  };

  // Pillar 19 — fetched only on demand (not on every login) since it's just
  // a human-readable log, not something any reply logic depends on.
  #refreshEvolutionLog = async () => {
    if (this.evolutionLog.length > 0) {
      this.evolutionLog = [];
      this.#render();
      return;
    }
    try {
      this.evolutionLog = await this.backendActor.list_my_evolution_log(10);
      this.#render();
    } catch (err) {
      console.error('[Skippy] evolution log fetch failed:', err);
    }
  };

  // Pillar 8 — read-only, refreshed once after login and on demand via the
  // dashboard's "Refresh" button. Failures are caught per-source so one
  // down provider doesn't blank out the other two readouts.
  #refreshFuel = async () => {
    try {
      this.cycleBalance = await this.backendActor.get_cycle_balance();
    } catch (err) {
      console.error('[Skippy fuel] cycle balance failed:', err);
    }
    try {
      const response = await fetch(`${PROXY_URL}/api/fuel`, {
        headers: { 'X-Skippy-Session': this.sessionToken },
      });
      this.fuelData = await response.json();
    } catch (err) {
      console.error('[Skippy fuel] /api/fuel failed:', err);
    }
    this.#render();
  };

  // DeepInfra's billing portal is a live, single-use Stripe session — unlike the other
  // providers' Top Up links (static pages, plain <a href>), this has to be minted fresh on
  // click via the proxy, then opened once it actually resolves.
  #openDeepInfraTopup = async () => {
    try {
      const response = await fetch(`${PROXY_URL}/api/deepinfra-topup`, {
        headers: { 'X-Skippy-Session': this.sessionToken },
      });
      const data = await response.json();
      if (!response.ok || !data.url) {
        console.error('[Skippy fuel] DeepInfra top-up failed:', data.error);
        this.statusMessage = 'Could not open DeepInfra billing portal.';
        this.#render();
        return;
      }
      window.open(data.url, '_blank', 'noopener');
    } catch (err) {
      console.error('[Skippy fuel] DeepInfra top-up failed:', err);
    }
  };

  // Dedicated silent stop, distinct from barging in with a new utterance:
  // sending a fresh message (even "stop") still gets its own reply, since
  // it's just normal conversation content. This instead only kills whatever
  // request/playback is in flight and says nothing back — no new
  // OpenRouter/ElevenLabs call at all.
  #silence = () => {
    this.#stopSpeaking();
    this.currentAbortController?.abort();
    ++this.requestSeq; // discard any late-arriving response from the aborted request
    this.statusMessage = 'Silenced.';
    this.#render();
  };

  // Deterministic test of the Dual-Voice audio pipeline (Pillar 18) —
  // Pillar 12 (Guardian Emergency Protocol). Originally only reachable via
  // the visible EMERGENCY PANIC button (Tactical mode only). As of
  // 2026-07-24 there are two more entry points that call this same
  // confirm-gate directly, from any mode: the covert desktop button
  // (.covert-panic, see #render) and a long-press on the mobile dock's
  // Steel Rain button (#handleDockSrPointerDown below). Both still land on
  // the same YES/CONFIRM dialog — no path skips that gate.
  #openEmergencyConfirm = () => {
    this.emergencyConfirmOpen = true;
    this.#render();
  };

  #closeEmergencyConfirm = () => {
    this.emergencyConfirmOpen = false;
    this.#render();
  };

  // Long-press (not a plain tap) on the mobile dock's Steel Rain button —
  // jumps straight to the emergency confirm dialog without first switching
  // modes. Short taps fall through to #handleDockSrClick's normal toggle.
  #handleDockSrPointerDown = () => {
    if (this.guestMode || this.emergencyActive) return;
    this.#dockSrLongPressFired = false;
    clearTimeout(this.#dockSrLongPressTimer);
    this.#dockSrLongPressTimer = setTimeout(() => {
      this.#dockSrLongPressFired = true;
      this.#openEmergencyConfirm();
    }, 600);
  };

  #handleDockSrPointerUp = () => {
    clearTimeout(this.#dockSrLongPressTimer);
  };

  #handleDockSrClick = () => {
    if (this.guestMode) return;
    if (this.#dockSrLongPressFired) {
      // The long-press already opened the emergency confirm dialog — this
      // trailing click is the same physical tap ending, not a new action.
      this.#dockSrLongPressFired = false;
      return;
    }
    this.operationalMode = this.operationalMode === 'tactical' ? 'default' : 'tactical';
    this.statusMessage = '';
    this.#render();
  };

  // 3rd tap. GPS + dispatch + entering Ghost Mode all happen here, in one
  // deliberate action — no further confirmation steps per the spec.
  #triggerEmergencyDispatch = async () => {
    this.emergencyConfirmOpen = false;
    this.statusMessage = 'Acquiring location...';
    this.#render();

    let lat = null;
    let lon = null;
    try {
      const position = await new Promise((resolve, reject) =>
        navigator.geolocation.getCurrentPosition(resolve, reject, { enableHighAccuracy: true, timeout: 10000 }),
      );
      lat = position.coords.latitude;
      lon = position.coords.longitude;
    } catch (err) {
      // GPS failure (denied, unavailable, timeout) — proceed without coordinates.
      // Emergency dispatch still fires and SMS still goes out; the map link is
      // omitted from the message. Not blocking on GPS is the right call here —
      // a denied location permission should never prevent a panic alert from sending.
      console.warn('[Skippy] GPS unavailable, dispatching without location:', err.message);
      this.statusMessage = 'GPS unavailable — dispatching without location...';
      this.#render();
    }

    // Go dark immediately — ghost mode activates on confirm, not on SMS success.
    // Twilio delivery is best-effort; a failed SMS must never block the lockdown.
    this.emergencyActive = true;
    this.ghostMode = true;
    this.commsOpen = false;
    this.statusMessage = '';
    this.#requestWakeLock();
    // Force mic on so "open comms" / "stand down" work even if listening wasn't
    // already active when the emergency fired. Routed through #startRecognition
    // (not a raw .start() call) so it gets the same recognitionActive guard and
    // InvalidStateError recovery as every other restart path.
    if (this.state === 'idle' && this.recognition) {
      this.state = 'listening';
      this.#startRecognition();
    }
    this.#render();

    // #startGuardianStream opens the device-role WebSocket using
    // this.emergencyToken — it MUST run after the token below is actually
    // set, not before. Confirmed live 2026-07-25: calling it first meant the
    // socket was built with the still-null token, and the proxy correctly
    // rejected every connection with close code 1008 "Invalid token or
    // role" — so no audio or relayed message ever reached either side, on
    // every prior live-fire test, deterministically (not a flaky timing
    // issue).
    try {
      const response = await fetch(`${PROXY_URL}/emergency-dispatch`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({ lat, lon }),
      });
      const data = await response.json();
      if (!response.ok) {
        console.error('[Skippy] Dispatch SMS failed:', data.error || response.status);
        return;
      }
      this.emergencyToken = data.token;
      this.emergencyId = await this.backendActor.start_emergency(data.token);
    } catch (err) {
      console.error('[Skippy] Dispatch request failed:', err.message);
      return;
    }

    await this.#startGuardianStream();
  };

  // Opens the device-role WebSocket to the proxy's live relay and starts
  // streaming mic audio up in periodic chunks. The proxy buffers/relays
  // live (Pillar 1's reasoning — streamed audio doesn't fit the canister's
  // 2MB message cap) and periodically hands back a "finalize" event with
  // everything since the last tick, which gets forwarded to the canister's
  // append-only evidentiary ledger from here (the proxy never calls the
  // canister directly, per Pillar 1's implementation note).
  #startGuardianStream = async () => {
    try {
      this.emergencyStream = await navigator.mediaDevices.getUserMedia({ audio: true });
    } catch (err) {
      this.statusMessage = `Couldn't access the microphone: ${err.message}`;
      this.#render();
      return;
    }

    // Real bug found on a real device 2026-07-27: acquiring this second,
    // independent getUserMedia stream (needed for the continuous device→
    // listener audio relay) at the same moment SpeechRecognition already
    // holds the mic silently starves recognition — confirmed live: voice
    // worked fine right up until the emergency triggered, then stopped
    // hearing anything at all, and did NOT self-heal even after standing
    // down released this stream again. 2026-07-28: stopping/restarting the
    // SAME native instance never recovered it in further testing — rebuild
    // it from scratch instead (see #resetRecognition), then wait a real beat
    // before starting the fresh instance so the Android HAL has time to
    // actually free the hardware lock now that both consumers are active.
    if (this.recognition && this.state !== 'idle') {
      this.#resetRecognition();
      setTimeout(() => {
        if (this.state !== 'idle' && !this.stopRequested) this.#startRecognition();
      }, 500);
    }

    const ws = new WebSocket(
      proxyWsUrl(`/emergency-ws?token=${this.emergencyToken}&role=device`),
    );
    this.emergencyWs = ws;

    // Diagnostic instrumentation added 2026-07-25 — this socket previously
    // had no onclose/onerror at all, so a silent disconnect (network blip,
    // Railway restart, idle timeout) would leave the UI stuck showing
    // "COMMS OPEN" while actually relaying nothing, with zero indication
    // anywhere. Confirmed live: relayed messages stopped arriving with no
    // client-side error surfaced. These logs exist to catch that on the next
    // live-fire test, not as a fix in themselves.
    ws.onclose = (event) => {
      console.warn('[Skippy emergency] device WS closed — code:', event.code, 'reason:', event.reason || '(none)');
    };
    ws.onerror = (event) => {
      console.error('[Skippy emergency] device WS error:', event);
    };

    ws.onmessage = async (event) => {
      console.log('[Skippy emergency] device WS message received, binary:', typeof event.data !== 'string');
      if (typeof event.data !== 'string') {
        // A relayed push-to-talk burst from a listener — only ever played
        // through the speaker when comms are explicitly open; Ghost Mode's
        // whole premise is zero sound/light otherwise.
        if (this.commsOpen) {
          const audio = new Audio(URL.createObjectURL(event.data));
          // Self-hearing gap, confirmed live 2026-07-25: playing this without
          // isSpeaking bookkeeping meant the continuous recognition treated a
          // relayed clip coming out of the speaker as a brand-new genuine
          // utterance — a real safety risk, since a bystander's relayed voice
          // could accidentally phrase-match "stand down"/"go dark" mid-relay
          // and kill the emergency. No transcript exists for real speech, so
          // #isLikelySelfEcho's content match can't help here, but the plain
          // isSpeaking guard in #handleFinalChunk covers the actual playback
          // window, which is the real risk surface.
          this.isSpeaking = true;
          this.currentSpeakingText = '';
          this.#render();
          const clearSpeaking = () => {
            this.isSpeaking = false;
            this.lastSpeakEndTime = Date.now();
            this.#render();
          };
          audio.onended = clearSpeaking;
          audio.onerror = clearSpeaking;
          audio.play().catch(clearSpeaking);
        }
        return;
      }
      let parsed;
      try {
        parsed = JSON.parse(event.data);
      } catch {
        return;
      }
      if (parsed.type === 'finalize') {
        const bytes = Uint8Array.from(atob(parsed.data), (c) => c.charCodeAt(0));
        this.backendActor.append_emergency_audio_chunk(this.emergencyId, bytes).catch((err) => {
          console.error('[Skippy emergency] failed to persist audio chunk:', err);
        });
      } else if (parsed.type === 'preset') {
        // Always show the text — silent, self-clearing, safe regardless of
        // comms state. Only the AUDIO readout is gated behind commsOpen
        // (speaking aloud while hiding could give away the spot); see
        // emergencyToast's declaration.
        this.#showEmergencyToast(parsed.text);
        if (this.commsOpen) {
          // Same self-hearing gap as the relayed-clip case above — routes
          // through the existing Economy TTS path (browser-native, no proxy
          // dependency, matches the original intent) instead of a raw
          // speechSynthesis call, so isSpeaking/currentSpeakingText/
          // lastSpokenText all get set correctly and #handleFinalChunk's
          // self-echo guards actually catch the readout instead of it being
          // re-heard as a genuine new command.
          this.#speakEconomy(parsed.text);
        }
      }
    };

    ws.onopen = () => {
      console.log('[Skippy emergency] device WS connected');
      // Announce current state immediately — a listener connecting after
      // this point (or reconnecting mid-session) has no other way to know.
      this.#sendCommsState(this.commsOpen);
      // A single long-running MediaRecorder with a timeslice only puts a
      // valid WebM header on its FIRST emitted chunk — every chunk after
      // that is a headerless continuation fragment a fresh <audio> element
      // on the listener side can't decode independently. Confirmed live
      // 2026-07-25: chunks were genuinely captured and sent (real byte
      // counts, confirmed via logging) but never audible on mobile at all,
      // while the listener's own Hold-to-Speak — a single non-timesliced
      // recording per press, i.e. one complete self-contained blob — played
      // back perfectly. Fix: stop/restart the recorder every interval
      // instead, so every emitted segment is independently valid, matching
      // the pattern that's already proven to work.
      const startSegment = () => {
        if (!this.emergencyStream || ws.readyState !== WebSocket.OPEN) return;
        const recorder = new MediaRecorder(this.emergencyStream);
        const segmentChunks = [];
        recorder.ondataavailable = (e) => {
          if (e.data.size > 0) segmentChunks.push(e.data);
        };
        recorder.onstop = async () => {
          if (segmentChunks.length > 0) {
            const blob = new Blob(segmentChunks, { type: 'audio/webm' });
            console.log('[Skippy emergency] outgoing mic segment, bytes:', blob.size);
            if (ws.readyState === WebSocket.OPEN) {
              ws.send(await blob.arrayBuffer());
            }
          }
          if (this.emergencyStream && ws.readyState === WebSocket.OPEN) startSegment();
        };
        recorder.start();
        this.emergencyRecorder = recorder;
        setTimeout(() => {
          if (recorder.state !== 'inactive') recorder.stop();
        }, 2000);
      };
      startSegment();
    };
  };

  #stopGuardianStream = () => {
    if (this.emergencyRecorder && this.emergencyRecorder.state !== 'inactive') {
      this.emergencyRecorder.stop();
    }
    this.emergencyRecorder = null;
    this.emergencyStream?.getTracks().forEach((t) => t.stop());
    this.emergencyStream = null;
    if (this.emergencyWs && this.emergencyWs.readyState < WebSocket.CLOSING) {
      this.emergencyWs.close();
    }
    this.emergencyWs = null;
    // Real bug found 2026-07-27: recognition didn't come back on its own
    // after standing down released the competing getUserMedia stream above
    // — see the matching comment in #startGuardianStream. Rebuild the
    // native instance on the way out too, not just on the way in.
    if (this.recognition && this.state !== 'idle') {
      this.#resetRecognition();
      setTimeout(() => {
        if (this.state !== 'idle' && !this.stopRequested) this.#startRecognition();
      }, 500);
    }
  };

  // "Skippy, stand down" — no phrase was specified in the original spec for
  // ending the emergency; this one was chosen to fit the existing tactical
  // theme. Flagged for the user to confirm/rename if they'd prefer another.
  #standDownEmergency = (text) => {
    // Idempotent for the same reason as #openComms above.
    if (!this.emergencyActive) return;
    this.#stopGuardianStream();
    this.emergencyActive = false;
    this.ghostMode = false;
    this.commsOpen = false;
    this.emergencyToken = null;
    this.emergencyId = null;
    // Confirmed 2026-07-22: standing down drops out of Tactical into Focus,
    // not all the way back to Default. Focus keeps the fast brain and
    // instant web access (still useful right after a real emergency) while
    // hiding the EMERGENCY PANIC button, since Focus never unlocks it.
    this.operationalMode = 'focus';
    const reply = 'Standing down. Emergency dispatch ended.';
    this.statusMessage = '';
    this.#recordTurn(text, reply);
    this.#render();
    this.#speak(reply);
    this.#releaseWakeLock();
  };

  // Requests a screen wake lock for the duration of a Ghost Mode emergency so
  // "open comms"/"stand down" keep registering on mobile — see the
  // #wakeLockSentinel field comment for the full reasoning. Silently no-ops
  // if the API is unsupported (older browsers) or the request is refused
  // (e.g. battery saver) — this is a mitigation, not something to block the
  // emergency flow over if it fails.
  #requestWakeLock = async () => {
    if (!('wakeLock' in navigator)) return;
    try {
      this.#wakeLockSentinel = await navigator.wakeLock.request('screen');
    } catch (err) {
      console.warn('[Skippy] wake lock request failed:', err.name, err.message);
    }
  };

  #releaseWakeLock = () => {
    if (this.#wakeLockSentinel) {
      this.#wakeLockSentinel.release().catch(() => {});
      this.#wakeLockSentinel = null;
    }
  };

  // Resets the 5s timer on each new message rather than stacking — only the
  // most recent incoming text is worth showing.
  #showEmergencyToast = (text) => {
    this.emergencyToast = text;
    this.#render();
    clearTimeout(this.#emergencyToastTimer);
    this.#emergencyToastTimer = setTimeout(() => {
      this.emergencyToast = null;
      this.#render();
    }, 5000);
  };

  // Lets the listener page (mobile) know whether it's worth trying to talk —
  // added 2026-07-25 after a real live-fire test showed a bystander's relayed
  // clip recorded while comms were closed just got silently discarded on this
  // end with no indication either side. See the live-ops page's
  // setCommsOpen for the other half.
  #sendCommsState = (open) => {
    if (this.emergencyWs && this.emergencyWs.readyState === WebSocket.OPEN) {
      this.emergencyWs.send(JSON.stringify({ type: 'comms_state', open }));
    }
  };

  #openComms = (text) => {
    // Idempotent — the interim-transcript emergency-phrase check above and
    // the normal final-chunk path can both legitimately fire for the same
    // utterance; skip the duplicate state-set/spoken-reply rather than
    // re-announcing "Comms open" twice.
    if (this.commsOpen) return;
    this.commsOpen = true;
    this.#sendCommsState(true);
    const reply = 'Comms open.';
    this.#recordTurn(text, reply);
    this.#render();
    this.#speak(reply);
  };

  // Deliberately no #speak() here — speaking "Going dark" out loud right as
  // Ghost Mode's whole point is silence would defeat the purpose. Logged to
  // the transcript only.
  #goDark = (text) => {
    if (!this.commsOpen) return;
    this.commsOpen = false;
    this.#sendCommsState(false);
    this.#recordTurn(text, 'Going dark.');
    this.#render();
  };

  #detachCurrentAudio = () => {
    // Clear ALL event handlers before resetting — otherwise a stale onended
    // or onplaying from the previous segment can fire after barge-in and flip
    // isSpeaking to false while the new audio is already playing, which
    // makes subsequent barge-ins blind (isSpeaking appears false to the
    // interim-result check even though Skippy is audibly talking).
    this.premiumAudioEl.oncanplaythrough = null;
    this.premiumAudioEl.onplaying = null;
    this.premiumAudioEl.onended = null;
    this.premiumAudioEl.onerror = null;
    // Fully reset the element (not just pause) so mobile browsers can't
    // silently auto-resume a previously-blocked play() later on, which is
    // how Premium audio can resurface and overlap with a fallback utterance.
    this.premiumAudioEl.pause();
    this.premiumAudioEl.removeAttribute('src');
    this.premiumAudioEl.load();
  };

  // Immediately silences whatever Skippy is currently saying (Premium audio
  // or the Economy speechSynthesis fallback) — used both to clear leftover
  // state before a new reply starts speaking, and to let a barged-in
  // utterance cut him off mid-sentence (see #askSkippy).
  #stopSpeaking = () => {
    // Confirmed live 2026-07-08: a Premium segment's 8s loadTimeout is a
    // setTimeout living in that segment's own closure — #detachCurrentAudio
    // clears the audio element's handlers, but does nothing to that pending
    // timer. If a NEW reply's #speak() fires before the old segment ever
    // settled (e.g. the karaoke offer's audio was still buffering when the
    // "yes" confirmation started the actual song), the orphaned timeout can
    // fire minutes later, call fallBackToEconomy for the OLD reply's stale
    // text, and stomp on whatever is currently playing — heard as two
    // voices talking over each other, or Premium audio randomly cutting to
    // Economy mid-performance. Bumping this on every stop invalidates any
    // in-flight segment's callbacks (see #speechGen checks below).
    this.#speechGen++;
    // Self-hearing gap closed 2026-07-19: onended/onstart are the ONLY
    // places that update lastSpokenText/lastSpeakEndTime, so a reply that
    // gets barge-in-interrupted (this function, called mid-sentence — see
    // #askSkippy) never touched either. #isLikelySelfEcho then compared any
    // leftover echo of the JUST-CUT-OFF reply against whatever the
    // PREVIOUS, already-completed reply said instead — real mic feedback
    // with near-zero overlap against a stale reference, so it sailed past
    // the 0.6 threshold as if it were a genuine new utterance. Only do this
    // when actually interrupting live audio (this.isSpeaking) — calling
    // #stopSpeaking as routine cleanup before a reply hasn't even started
    // yet has nothing worth capturing.
    if (this.isSpeaking && this.currentSpeakingText) {
      this.lastSpokenText = this.currentSpeakingText;
      this.lastSpeakEndTime = Date.now();
    }
    if (this.#economySpeakTimer !== null) {
      clearTimeout(this.#economySpeakTimer);
      this.#economySpeakTimer = null;
    }
    window.speechSynthesis?.cancel();
    this.#detachCurrentAudio();
    this.isSpeaking = false;
    this.currentSpeakingText = '';
    this._restartRecognitionAfterTTS = false;
  };

  // onComplete is optional and only used by callers that need to know when
  // speaking has genuinely finished (e.g. #performKaraoke resuming
  // recognition afterward) — every existing call site simply omits it.
  #speak = (text, onComplete = null) => {
    if (this.voiceMuted) {
      if (onComplete) onComplete();
      return;
    }
    // Ghost Mode's whole premise is zero sound — Skippy's own replies to
    // unrelated questions asked mid-emergency must stay silent too, not
    // just the dedicated open-comms/go-dark acknowledgments.
    if (this.ghostMode && !this.commsOpen) {
      if (onComplete) onComplete();
      return;
    }
    this.#stopSpeaking();

    if (this.voiceMode === 'economy') {
      // No real singing synthesis exists client-side — Dual-Voice routing
      // is Premium/ElevenLabs-only. Strip the lyric markers and speak the
      // verse as plain text through the same Economy voice.
      this.#speakEconomy(stripMarkdown(text).replace(/🎶/g, ''), onComplete);
      return;
    }

    // Split BEFORE stripping markdown — stripMarkdown drops entire *...* spans
    // (stage directions), which would wipe lyric content like "🎶 *verse* 🎶"
    // before splitVoiceSegments ever sees it. For singing segments, unwrap
    // asterisks (keep the lyric text); for conversational, drop them (stage dirs).
    const segments = splitVoiceSegments(text)
      .map((seg) => ({
        ...seg,
        text:
          seg.voice === 'singing'
            ? seg.text.replace(/\*\*(.*?)\*\*/g, '$1').replace(/\*(.*?)\*/g, '$1').trim()
            : stripMarkdown(seg.text),
      }))
      .filter((seg) => seg.text.length > 0);

    // Unlike `segments` above, this fallback had no empty-text guard —
    // confirmed live 2026-07-11: a reply that stripped down to nothing
    // (e.g. content that's entirely formatting/code once stripMarkdown runs)
    // still reached here, sending `/speak?text=` with an empty parameter,
    // which the proxy correctly 400s, surfacing as a "media error" fallback
    // to Economy for a reply that never had anything to actually say.
    const fallbackText = stripMarkdown(text);
    if (segments.length === 0 && !fallbackText) {
      if (onComplete) onComplete();
      return;
    }

    this.#playPremiumSegments(
      segments.length > 0 ? segments : [{ text: fallbackText, voice: 'conversational' }],
      0,
      onComplete,
    );
  };

  // Dual-Voice routing ("Marco Hietala Protocol") — plays a reply's
  // conversational and 🎶-wrapped singing segments in order, each through its
  // own ElevenLabs voice (the proxy resolves which via /speak?voice=singing).
  // Same sequential-<audio>-per-chunk precedent already used by the Guardian
  // live-ops listener page. A reply with no 🎶 markers is just one segment,
  // so this degenerates to the previous single-call behavior unchanged.
  #playPremiumSegments = (segments, index, onComplete = null) => {
    if (index >= segments.length) return;
    const { text: segText, voice } = segments[index];
    // Whole reply's length (not just this segment) — used to scale the
    // post-speech mic cooldown, see #computeSpeakCooldownMs.
    const totalReplyLength = segments.reduce((sum, s) => sum + s.text.length, 0);
    const totalReplyText = segments.map((s) => s.text).join(' ');

    // Captured once per segment-playback attempt — see #speechGen's
    // declaration for why every async callback below re-checks this before
    // acting instead of trusting `settled` alone.
    const myGen = this.#speechGen;
    let hasStartedPlaying = false;
    let settled = false;
    // Reuse the same, already-unlocked element rather than constructing a
    // new Audio() each time — a fresh element has no user-gesture history
    // and mobile browsers will block it regardless of timing.
    const audio = this.premiumAudioEl;
    const voiceParam = voice === 'singing' ? '&voice=singing' : '';
    // gainNode is null if Web Audio isn't supported or the graph was never
    // unlocked yet — falls back to native (un-boosted) volume in that case.
    if (this.gainNode) {
      this.gainNode.gain.value = voice === 'singing' ? SINGING_VOICE_GAIN : 1.0;
    }
    audio.src = `${PROXY_URL}/speak?text=${encodeURIComponent(segText)}&session=${encodeURIComponent(this.sessionToken)}${voiceParam}`;
    audio.load();

    const fallBackToEconomy = (reason) => {
      if (settled) return;
      settled = true;
      clearTimeout(loadTimeout);
      // A newer #speak() (or a barge-in) has already superseded this
      // segment — its own #stopSpeaking() already silenced everything, so
      // acting on this now-stale attempt would only stomp on audio that's
      // legitimately playing for the CURRENT reply. Bail out silently.
      if (myGen !== this.#speechGen) return;
      console.warn('[Skippy] premium audio unavailable, falling back:', reason);
      // Fully detach (not just stop) so a still-buffering stream can never
      // resume and play on top of the fallback voice we're about to start.
      this.#detachCurrentAudio();
      this.statusMessage = 'Premium voice unavailable — falling back to browser voice.';
      this.#render();
      // Speak this segment AND everything still queued after it in one
      // Economy utterance, rather than dropping the rest of the reply.
      const remainder = segments
        .slice(index)
        .map((s) => s.text)
        .join(' ')
        .replace(/🎶/g, '');
      this.#speakEconomy(remainder);
    };

    audio.onplaying = () => {
      hasStartedPlaying = true;
      settled = true; // prevent load timeout from triggering fallback once audio is actually playing
      clearTimeout(loadTimeout);
      this.isSpeaking = true;
      // See #stopSpeaking's comment — this is what a barge-in mid-segment
      // copies into lastSpokenText. The REMAINING segments (not yet played)
      // could arguably be excluded, but including the full reply is the
      // safer direction for self-echo detection: worst case it's slightly
      // too permissive about what counts as "his own words," never too
      // strict about blocking a genuine new user utterance.
      this.currentSpeakingText = totalReplyText;
      this.#render();
    };

    audio.onended = () => {
      if (index + 1 < segments.length) {
        this.#playPremiumSegments(segments, index + 1, onComplete);
      } else {
        this.isSpeaking = false;
        this.lastSpeakEndTime = Date.now();
        this.speakCooldownMs = App.#computeSpeakCooldownMs(totalReplyLength);
        this.lastSpokenText = totalReplyText;
        this.#render();
        // If recognition died while TTS had audio focus, restart it now.
        this.#muteRecognitionBriefly();
        if (this._restartRecognitionAfterTTS && this.state !== 'idle' && !this.stopRequested && !this.recognitionActive) {
          this._restartRecognitionAfterTTS = false;
          setTimeout(() => this.#startRecognition(), App.#postTtsMuteMs);
        }
        // Karaoke-audio chaining (see #performKaraoke) — lets a spoken hype
        // line finish naturally before the real generated song starts,
        // without folding ACE-Step's data: URI playback into this function's
        // TTS-segment logic.
        if (onComplete) onComplete();
      }
    };

    audio.onerror = () => {
      // Once Premium audio is actually playing, a later/transient media error
      // shouldn't trigger the Economy fallback on top of audio that's already
      // audible — only fall back if it never managed to start at all.
      if (hasStartedPlaying) {
        console.warn('[Skippy] premium audio errored after playback started — ignoring fallback');
        this.isSpeaking = false;
        this.lastSpeakEndTime = Date.now();
        this.speakCooldownMs = App.#computeSpeakCooldownMs(totalReplyLength);
        this.lastSpokenText = totalReplyText;
        this.#render();
        this.#muteRecognitionBriefly();
        return;
      }
      fallBackToEconomy('media error');
    };

    // Wait until the browser says it has buffered enough to play through
    // without stalling before calling play(). Calling play() immediately
    // (before any data has loaded) can trip mobile autoplay checks
    // prematurely — the promise rejects right away, but the stream keeps
    // buffering in the background and starts playing moments later anyway,
    // stacking on top of whatever fallback voice already started speaking.
    // Using the on* property (not addEventListener) so reusing this same
    // element across calls can't accumulate stale listeners from a
    // previous, abandoned reply.
    audio.oncanplaythrough = () => {
      audio.oncanplaythrough = null;
      clearTimeout(loadTimeout);
      if (settled) return;
      // Android suspends the AudioContext when the SpeechRecognizer grabs
      // audio focus (on restart/dong). Resume it before every play so TTS
      // isn't silenced by a suspended context mid-response.
      const doPlay = () => audio.play().catch((err) => {
        fallBackToEconomy(`autoplay rejected: ${err.name} ${err.message}`);
      });
      if (this.audioContext && this.audioContext.state === 'suspended') {
        this.audioContext.resume().then(doPlay).catch(doPlay);
      } else {
        doPlay();
      }
    };

    // Guard against the stream never buffering enough to fire
    // canplaythrough at all (stalled connection, proxy dying mid-stream).
    const loadTimeout = setTimeout(() => {
      fallBackToEconomy('timed out waiting for audio to buffer');
    }, 8000);
  };

  #speakEconomy = (text, onComplete = null) => {
    if (!window.speechSynthesis) {
      if (onComplete) onComplete();
      return;
    }
    // Make sure no Premium audio is left lingering/about to resume underneath this.
    this.#detachCurrentAudio();
    window.speechSynthesis.cancel();
    // Several browsers don't synchronously flush the SpeechSynthesis queue
    // on cancel() — a speak() called in the very same tick can race with
    // the cancellation and produce dropped or out-of-order utterances.
    // Deferring a tick lets the cancellation fully settle first.
    // #economySpeakTimer lets #stopSpeaking cancel this before it fires,
    // preventing economy from starting on top of a premium reply that begins
    // during the same gap (the overlap-voice bug confirmed 2026-06-26).
    this.#economySpeakTimer = setTimeout(() => {
      this.#economySpeakTimer = null;
      const utterance = new SpeechSynthesisUtterance(stripMarkdown(text));
      utterance.onstart = () => {
        this.isSpeaking = true;
        this.currentSpeakingText = text; // see #stopSpeaking's comment
        this.#render();
      };
      utterance.onend = () => {
        this.isSpeaking = false;
        this.lastSpeakEndTime = Date.now();
        this.speakCooldownMs = App.#computeSpeakCooldownMs(text.length);
        this.lastSpokenText = text;
        this.#render();
        // If recognition died while TTS had audio focus, restart it now.
        // Mirrors the Premium audio path below — without this, Economy-voiced
        // replies (used for Ghost Mode/system notifications) can leave
        // recognition permanently off if it happened to end mid-utterance.
        this.#muteRecognitionBriefly();
        if (this._restartRecognitionAfterTTS && this.state !== 'idle' && !this.stopRequested && !this.recognitionActive) {
          this._restartRecognitionAfterTTS = false;
          setTimeout(() => this.#startRecognition(), App.#postTtsMuteMs);
        }
        if (onComplete) onComplete();
      };
      window.speechSynthesis.speak(utterance);
    }, 0);
  };

  #toggleVoiceMode = () => {
    this.voiceMode = this.voiceMode === 'premium' ? 'economy' : 'premium';
    this.#render();
  };

  #toggleVoiceMuted = () => {
    this.voiceMuted = !this.voiceMuted;
    if (this.voiceMuted) {
      // Muting should shut him up immediately, not just suppress future replies.
      this.#stopSpeaking();
    }
    this.#render();
  };

  #toggleNoteMode = () => {
    this.manualNoteMode = !this.manualNoteMode;
    this.#render();
  };

  #refreshSections = async () => {
    this.sections = await this.backendActor.list_sections_by_manual(
      this.selectedManual,
    );
    this.manualBrowserOpen = true;
    // The section list now renders in the center column (2026-07-18), not
    // this sidebar panel — on mobile the sidebar is a slide-out drawer over
    // the center column, so it has to close for "Open" to actually show
    // anything.
    this.showRightDrawer = false;
    this.#render();
  };

  #closeManualBrowser = () => {
    this.manualBrowserOpen = false;
    this.#render();
  };

  #handleManualChange = (e) => {
    this.selectedManual = e.target.value;
    this.#render();
  };

  #toggleLexicon = () => {
    this.lexiconOpen = !this.lexiconOpen;
    this.#render();
  };

  #toggleManual = async () => {
    if (!this.manualOpen && !this.manualContent) {
      const res = await fetch('/SKIPPY_USER_MANUAL.md').catch(() => null);
      this.manualContent = res && res.ok ? await res.text() : '(Manual not found)';
    }
    this.manualOpen = !this.manualOpen;
    this.#render();
  };

  #downloadManual = async () => {
    if (!this.manualContent) { alert('Open the manual first.'); return; }
    const doc = new Document({
      sections: [{
        children: [
          new Paragraph({ heading: HeadingLevel.HEADING_1, children: [new TextRun('Skippy User Manual')] }),
          new Paragraph({ children: [new TextRun(`Generated: ${new Date().toLocaleDateString()}`)] }),
          new Paragraph({ children: [] }),
          ...markdownToDocxParagraphs(this.manualContent),
        ],
      }],
    });
    const blob = await Packer.toBlob(doc);
    const url = URL.createObjectURL(blob);
    const a = document.createElement('a');
    a.href = url; a.download = 'Skippy_User_Manual.docx';
    a.click();
    URL.revokeObjectURL(url);
  };

  // Generic by design (matches delete_manual_section on the backend) — works
  // for any manual section, not just notes, so the same button will cover
  // Phase 5.6's Knowledge Manager later.
  #deleteSection = async (id) => {
    if (!window.confirm('Delete this entry permanently? This cannot be undone.')) {
      return;
    }
    await this.backendActor.delete_manual_section(id);
    await this.#refreshSections();
  };

  // Knowledge Manager bulk delete (Pillar 6's RAG manual hygiene patch) —
  // one atomic backend call, distinct from #deleteSection's per-entry delete.
  #deleteManual = async () => {
    if (
      !window.confirm(
        `Permanently delete the entire "${this.selectedManual}" manual and everything in it? This cannot be undone.`,
      )
    ) {
      return;
    }
    await this.backendActor.delete_manual(this.selectedManual);
    this.manualOptions = this.manualOptions.filter((m) => m !== this.selectedManual);
    if (this.manualOptions.length === 0) this.manualOptions = [NOTES_MANUAL];
    this.selectedManual = this.manualOptions[0];
    await this.#refreshSections();
  };

  // Neo Skin upload (Pillar 6) — reads the file client-side, sends the raw
  // text to the proxy's /chunk-and-embed (chunking + the one external
  // OpenRouter embeddings call), then persists the result to the canister
  // itself with its own identity, same stateless-proxy pattern as every
  // other canister write in this file.
  #uploadManualFile = async (e) => {
    const file = e.target.files?.[0];
    if (!file) return;

    const manualName = window.prompt(
      'Manual name for this upload (defaults to the file name — edit if you want something else):',
      file.name,
    );
    if (!manualName || !manualName.trim()) {
      e.target.value = '';
      return;
    }
    const name = manualName.trim();
    const category = (
      window.prompt(
        'Category/type for this manual (e.g. code, manual, reference) — optional, helps filtering later:',
        '',
      ) || ''
    ).trim();
    e.target.value = ''; // always reset so re-selecting the same file fires another change event

    this.statusMessage = `Chunking & embedding "${file.name}"...`;
    this.#render();

    try {
      // multipart/form-data, not JSON — the proxy needs the original file
      // bytes to parse PDF/.docx itself (server.js's extractText), and this
      // also sidesteps express.json()'s small default body-size limit,
      // which a real document upload would otherwise exceed. Deliberately
      // no explicit Content-Type header: fetch sets the multipart boundary
      // itself when given a FormData body, which a manual header would break.
      const formData = new FormData();
      formData.append('file', file);
      const response = await fetch(`${PROXY_URL}/chunk-and-embed`, {
        method: 'POST',
        headers: { 'X-Skippy-Session': this.sessionToken },
        body: formData,
      });
      const data = await response.json();
      if (!response.ok) {
        this.statusMessage = data.error || 'Failed to chunk/embed the document.';
        this.#render();
        return;
      }

      await this.backendActor.add_manual_chunks(name, category ? [category] : [], data.chunks);
      if (category) this.manualCategories.set(name, category);
      if (!this.manualOptions.includes(name)) {
        this.manualOptions = [...this.manualOptions, name];
      }
      this.selectedManual = name;
      // Deliberately no #refreshSections() here — a successful upload should
      // only ever show a status message, never auto-dump the document's full
      // content onto the screen. Viewing it is the explicit "Open" button's
      // job (select a manual, then open it), not an automatic side effect.
      const successMessage = `Uploaded ${data.chunks.length} chunk(s) into "${name}".`;
      this.statusMessage = successMessage;
      this.#render();
      // Auto-clear after a few seconds rather than leaving an upload
      // confirmation on screen indefinitely — but only if nothing else has
      // since overwritten it (e.g. the user immediately asked Skippy
      // something, which has its own status messages we shouldn't stomp on).
      setTimeout(() => {
        if (this.statusMessage === successMessage) {
          this.statusMessage = '';
          this.#render();
        }
      }, 5000);
    } catch (err) {
      this.statusMessage = `Upload failed: ${err.message}`;
      this.#render();
    }
  };

  // "Skippy Eyes" (vision) — client-side resize/compress BEFORE the image
  // ever leaves the device. Keeps typical payloads well under the proxy's
  // 6mb express.json() limit and controls DeepInfra cost/latency (a full-res
  // phone photo can be 4-8MB; a 1024px-longest-side JPEG at q0.75 is
  // typically 80-250KB). createImageBitmap avoids the extra <img> load/decode
  // round-trip a FileReader.readAsDataURL + new Image() approach would need.
  async #compressImageToDataUrl(file, { maxDim = 1024, quality = 0.75 } = {}) {
    const bitmap = await createImageBitmap(file);
    const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
    const w = Math.round(bitmap.width * scale);
    const h = Math.round(bitmap.height * scale);
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    canvas.getContext('2d').drawImage(bitmap, 0, 0, w, h);
    bitmap.close?.();
    return canvas.toDataURL('image/jpeg', quality);
  }

  // Fires on the hidden attach-photo <input>'s own click, BEFORE its default
  // action (opening the native file/camera picker) runs. Real bug found on a
  // real device 2026-08-05: taking a photo via the native camera app hands
  // the camera/mic hardware to that app while SpeechRecognition is still
  // actively listening — the SAME hardware-contention wedging already
  // root-caused for Guardian Emergency's second getUserMedia stream (see
  // #startGuardianStream's comment). The first fix (rebuild the native
  // object via #resetRecognition() AFTER the picker closed and handed a file
  // back) still left a residual bug per live testing — the fix was reactive,
  // cleaning up after contention already happened. Karaoke's own fix for the
  // equivalent self-echo problem is preventative instead: stop listening
  // entirely before the risky window opens (see #performKaraoke's comment —
  // "nothing else can be said... the mic picking up his own hype line is
  // exactly what caused" the collision). This click handler is the one place
  // that fires before the OS camera app can grab hardware at all, so
  // stopping here means the native picker never opens while listening is
  // active — no contention, nothing to reset afterward.
  #handlePhotoPickerOpening = () => {
    this.#imageAttachWasListening = this.state === 'listening';
    if (this.#imageAttachWasListening) this.#stopListening();
  };

  // Fired once the native picker closes (file chosen or cancelled). Only
  // STAGES the attachment locally (mirrors #uploadManualFile's
  // e.target.value reset so re-selecting the identical file still fires a
  // change event) — the actual /respond call happens on the next Send tap,
  // see #askSkippy. Resumes listening (if #handlePhotoPickerOpening stopped
  // it) on every exit path, including "no file picked" and "wrong file
  // type" — mirrors #performKaraoke's resumeListening, called only if we
  // were the one who stopped it.
  #handleImageAttach = async (e) => {
    const file = e.target.files?.[0];
    e.target.value = '';
    const resumeListening = () => {
      if (this.#imageAttachWasListening) this.#startListening();
      this.#imageAttachWasListening = false;
    };
    if (!file) {
      resumeListening();
      return;
    }
    if (!file.type.startsWith('image/')) {
      this.statusMessage = 'That file is not an image.';
      this.#render();
      resumeListening();
      return;
    }
    this.imageCompressing = true;
    this.#render();
    try {
      const dataUrl = await this.#compressImageToDataUrl(file);
      this.pendingImage = { dataUrl, fileName: file.name };
    } catch (err) {
      this.statusMessage = `Couldn't read that photo: ${err.message}`;
    } finally {
      this.imageCompressing = false;
      this.#render();
      resumeListening();
    }
  };

  #clearPendingImage = () => {
    this.pendingImage = null;
    this.#render();
  };

  // Neo Skin "drop a URL" upload — same pipeline as #uploadManualFile, just
  // sourced from a URL the user found and verified themselves (rather than
  // a local file), via the proxy's /chunk-and-embed-url (which fetches the
  // URL server-side with its own SSRF guardrails — see server.js). Reads
  // the URL straight from the DOM on click rather than as a controlled
  // input, same established pattern as the typed-message box (Phase 5.3) —
  // avoids fighting with this component's own re-renders.
  #uploadManualFromUrl = async () => {
    const input = document.getElementById('manual-url-input');
    const url = input?.value.trim();
    if (!url) return;

    let defaultName;
    try {
      defaultName = new URL(url).hostname;
    } catch {
      this.statusMessage = 'That doesn\'t look like a valid URL.';
      this.#render();
      return;
    }

    const manualName = window.prompt(
      'Manual name for this upload (defaults to the URL\'s hostname — edit if you want something else):',
      defaultName,
    );
    if (!manualName || !manualName.trim()) return;
    const name = manualName.trim();
    const category = (
      window.prompt(
        'Category/type for this manual (e.g. code, manual, reference) — optional, helps filtering later:',
        '',
      ) || ''
    ).trim();

    this.statusMessage = `Fetching, chunking & embedding ${url}...`;
    this.#render();

    try {
      const response = await fetch(`${PROXY_URL}/chunk-and-embed-url`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', 'X-Skippy-Session': this.sessionToken },
        body: JSON.stringify({ url }),
      });
      const data = await response.json();
      if (!response.ok) {
        this.statusMessage = data.error || 'Failed to fetch/chunk/embed that URL.';
        this.#render();
        return;
      }

      await this.backendActor.add_manual_chunks(name, category ? [category] : [], data.chunks);
      if (category) this.manualCategories.set(name, category);
      if (!this.manualOptions.includes(name)) {
        this.manualOptions = [...this.manualOptions, name];
      }
      this.selectedManual = name;
      if (input) input.value = '';
      const successMessage = `Uploaded ${data.chunks.length} chunk(s) into "${name}" from ${url}.`;
      this.statusMessage = successMessage;
      this.#render();
      setTimeout(() => {
        if (this.statusMessage === successMessage) {
          this.statusMessage = '';
          this.#render();
        }
      }, 5000);
    } catch (err) {
      this.statusMessage = `Upload failed: ${err.message}`;
      this.#render();
    }
  };

  #statusText() {
    switch (this.state) {
      case 'listening':
        return 'Listening for trigger phrase...';
      case 'dictating':
        return 'Recording note...';
      default:
        return 'Idle';
    }
  }

  #renderAuthGate() {
    let body;
    if (this.authState === 'rejected') {
      body = html`
        <main class="login-screen">
          <h1 class="login-title">Skippy</h1>
          <p class="status">
            Not authorized. Your Principal is not on the whitelist:
          </p>
          <p class="principal">${this.principalText}</p>
          ${this.authError
            ? html`<details class="status"><summary>Error detail</summary><p style="word-break: break-all; font-size:0.8em;">${this.authError}</p></details>`
            : ''}
          <p class="status">
            Add it to <code>COMMANDER_PRINCIPAL</code> or
            <code>PARTNER_PRINCIPAL</code> in <code>.env</code>, then
            <code>npm run deploy:local</code> again.
          </p>
          <button @click=${this.#logout}>Log out</button>
        </main>
      `;
    } else {
      body = html`
        <main class="login-screen">
          <h1 class="login-title">Skippy</h1>
          <button
            class="login-btn"
            @click=${this.#login}
            ?disabled=${this.authState === 'loading'}
          >
            ${this.authState === 'loading'
              ? 'Signing in...'
              : 'Login with Internet Identity'}
          </button>
          ${this.authError ? html`<p class="status">${this.authError}</p>` : ''}
          <img src="/bad-marine-logo.png" alt="Bad Marine LLC" class="login-logo" />
        </main>
      `;
    }
    render(body, document.getElementById('root'));
  }

  #render() {
    if (this.authState !== 'ready') {
      this.#renderAuthGate();
      return;
    }

    const micUnsupported = !SpeechRecognitionImpl;

    const liveBrainState = this.isSpeaking
      ? 'streaming'
      : this.statusMessage.endsWith('...') && this.statusMessage !== "I'm listening..."
        ? 'processing'
        : 'idle';

    let body = html`
      <div class="command-deck">
        ${this.ghostMode && !DEBUG_SHOW_GHOST_MODE_UI
          ? this.commsOpen
            ? html`<div style="position:fixed;inset:0;background:#0a0a0a;z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;gap:1.5em;color:#d1d5db;font-family:inherit;">
                <div style="font-size:1.1em;letter-spacing:0.12em;color:#00e5ff;text-transform:uppercase;">● COMMS OPEN</div>
                <div style="font-size:0.8em;color:#555;letter-spacing:0.06em;line-height:1.8;text-align:center;">
                  "Skippy, go dark" — silence<br/>
                  "Skippy, stand down" — end emergency
                </div>
                ${this.emergencyToast
                  ? html`<div style="color:#00e5ff;font-size:0.9em;text-align:center;padding:0 2em;">${this.emergencyToast}</div>`
                  : ''}
                ${this.liveTranscript
                  ? html`<div style="position:fixed;bottom:3.5em;left:1em;right:1em;color:#333;font-size:0.7em;text-align:center;">${this.liveTranscript}</div>`
                  : ''}
                <div style="position:fixed;bottom:1.5em;left:0;right:0;display:flex;justify-content:center;gap:1.2em;">
                  <button
                    @click=${() => this.#goDark()}
                    style="background:transparent;border:1px solid #222;color:#00e5ff;opacity:0.65;padding:0.8em 1.3em;font-size:0.7em;letter-spacing:0.08em;text-transform:uppercase;border-radius:4px;"
                  >Go Dark</button>
                  <button
                    @click=${() => this.#standDownEmergency()}
                    style="background:transparent;border:1px solid #222;color:#00e5ff;opacity:0.65;padding:0.8em 1.3em;font-size:0.7em;letter-spacing:0.08em;text-transform:uppercase;border-radius:4px;"
                  >Stand Down</button>
                </div>
              </div>`
            : html`<div style="position:fixed;inset:0;background:black;z-index:9999;display:flex;flex-direction:column;align-items:center;justify-content:center;">
                ${this.emergencyToast
                  ? html`<div style="color:#444;font-size:0.85em;text-align:center;padding:0 2em;letter-spacing:0.03em;">${this.emergencyToast}</div>`
                  : ''}
                ${this.liveTranscript
                  ? html`<div style="position:fixed;bottom:3.5em;left:1em;right:1em;color:#222;font-size:0.7em;text-align:center;">${this.liveTranscript}</div>`
                  : ''}
                <div style="position:fixed;bottom:1.5em;left:0;right:0;display:flex;justify-content:center;gap:1.2em;">
                  <button
                    @click=${() => this.#openComms()}
                    style="background:transparent;border:1px solid #1a1a1a;color:#333;padding:0.8em 1.3em;font-size:0.7em;letter-spacing:0.08em;text-transform:uppercase;border-radius:4px;"
                  >Open Comms</button>
                  <button
                    @click=${() => this.#standDownEmergency()}
                    style="background:transparent;border:1px solid #1a1a1a;color:#333;padding:0.8em 1.3em;font-size:0.7em;letter-spacing:0.08em;text-transform:uppercase;border-radius:4px;"
                  >Stand Down</button>
                </div>
              </div>`
          : ''}

        ${this.lexiconOpen
          ? html`
              <div
                style="position: fixed; inset: 0; background: rgba(0,0,0,0.5); display: flex; align-items: center; justify-content: center; z-index: 1000;"
                @click=${this.#toggleLexicon}
              >
                <div
                  class="lexicon-modal"
                  style="background: var(--bg-dark-armor); color: var(--text-brushed-aluminum); max-width: 640px; max-height: 80vh; overflow-y: auto; padding: 16px 24px; border-radius: 8px; border: 1px solid var(--border-strong);"
                  @click=${(e) => e.stopPropagation()}
                >
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.5em;">
                    <h2 style="margin:0;">Skippy Command Lexicon</h2>
                    <button @click=${this.#toggleLexicon}>✕ Close</button>
                  </div>
                  <p class="status">
                    This lexicon details all active voice and text trigger phrases, categorized by
                    functional module.
                  </p>
                  ${[...new Set(COMMAND_LEXICON_ENTRIES.map((e) => e.category))].map(
                    (category) => html`
                      <h3>${category}</h3>
                      ${COMMAND_LEXICON_ENTRIES.filter((e) => e.category === category).map(
                        (entry) => html`
                          <p>
                            <strong>Trigger Phrases:</strong> "${entry.phrases.join('" | "')}"<br />
                            <strong>Action:</strong> ${entry.description}
                          </p>
                        `,
                      )}
                    `,
                  )}
                  <button @click=${this.#toggleLexicon}>✕ Close</button>
                </div>
              </div>
            `
          : ''}

        ${this.manualOpen
          ? html`
              <div
                style="position:fixed;inset:0;background:rgba(0,0,0,0.5);display:flex;align-items:center;justify-content:center;z-index:1000;"
                @click=${this.#toggleManual}
              >
                <div
                  style="background:var(--bg-dark-armor);color:var(--text-brushed-aluminum);max-width:680px;width:95%;max-height:85vh;overflow-y:auto;padding:16px 24px;border-radius:8px;border:1px solid var(--border-strong);"
                  @click=${(e) => e.stopPropagation()}
                >
                  <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:0.8em;position:sticky;top:0;background:var(--bg-dark-armor);padding-bottom:0.5em;border-bottom:1px solid var(--border-subtle);">
                    <h2 style="margin:0;">Skippy User Manual</h2>
                    <div style="display:flex;gap:0.5em;">
                      <button @click=${this.#downloadManual}>↓ Download</button>
                      <button @click=${this.#toggleManual}>✕ Close</button>
                    </div>
                  </div>
                  <pre style="white-space:pre-wrap;font-family:inherit;font-size:0.85em;line-height:1.6;margin:0;">${this.manualContent}</pre>
                  <div style="display:flex;justify-content:flex-end;gap:0.5em;margin-top:1em;padding-top:0.5em;border-top:1px solid var(--border-subtle);">
                    <button @click=${this.#downloadManual}>↓ Download</button>
                    <button @click=${this.#toggleManual}>✕ Close</button>
                  </div>
                </div>
              </div>
            `
          : ''}

        <header class="topbar">
          <h1>
            <button
              class="mobile-only"
              style="background:none;border:none;font-size:1.3em;padding:0.15em 0.35em;cursor:pointer;color:var(--text-brushed-aluminum);"
              @click=${() => { this.showLeftDrawer = !this.showLeftDrawer; this.showRightDrawer = false; this.#render(); if (!this.showLeftDrawer) document.activeElement?.blur(); }}
              title="Workspace &amp; Config"
            >☰</button>
            <span
              class="${this.statusMessage === 'Skippy is thinking...' ? 'skippy-thinking' : ''}"
              style="letter-spacing:0.03em;cursor:pointer;${this.voiceMuted ? 'opacity:0.45;text-decoration:line-through;' : ''}"
              title="${this.voiceMuted ? 'Text-only mode — click to unmute' : 'Click to mute (text only)'}"
              @click=${this.#toggleVoiceMuted}
            >Skippy</span>
            <span class="desktop-only">${this.guestMode
              ? html`<button class="badge active" @click=${this.#unlockGuestMode} title="Click to unlock">🔒 Guest Mode Active</button>`
              : html`<button @click=${() => this.#enableGuestMode()}>Enable Guest Mode</button>`}</span>
            <span class="mobile-only">${this.guestMode
              ? html`<button class="badge active" style="font-size:0.8em;padding:0.2em 0.5em;" @click=${this.#unlockGuestMode}>🔒 Guest</button>`
              : html`<button style="font-size:0.8em;padding:0.2em 0.5em;" @click=${() => this.#enableGuestMode()}>Guest</button>`}</span>
          </h1>
          <span class="topbar-brand mobile-only">
            <img src="/bad-marine-logo.png" alt="Bad Marine LLC" />
          </span>
          <div class="badges">
            <button
              class="badge desktop-only ${this.voiceMode === 'premium' ? 'active' : ''}"
              @click=${this.#toggleVoiceMode}
              ?disabled=${this.voiceMuted || this.guestMode}
            >
              Voice: ${this.voiceMode === 'premium' ? 'Premium 🎙' : 'Economy 💬'}
            </button>
            ${this.guestMode
              ? ''
              : html`
                  <button
                    class="badge desktop-only ${this.superBrainLocked ? 'active' : ''}"
                    @click=${() => this.#setSuperBrainLock(!this.superBrainLocked)}
                  >
                    Super Brain: ${this.superBrainLocked ? 'ON' : 'OFF'} 🧠
                  </button>
                `}
            <span
              class="tier-dot"
              title="${this.onPaidTier ? `Fallback active — ${this.lastModel}` : `Primary — ${this.lastModel || 'free tier'}`}"
              style="${(() => {
                const TIER_COLORS = ['','','','#f59e0b','#f97316','#ef4444','#dc2626'];
                const c = TIER_COLORS[this.tierIndex] || '';
                return c
                  ? `background:${c};border-color:${c};box-shadow:0 0 6px ${c}b3;cursor:pointer`
                  : 'cursor:pointer';
              })()}"
              @click=${() => {
                // 2026-07-18: no longer gated on this.brainTiers existing —
                // the modal now has a full "cold" placeholder view (see
                // below) for a tier that hasn't answered yet this session,
                // so there's no real reason to make the user wait for
                // Skippy's first reply just to open this at all.
                this.viewedBrainTier = this.brainTiersTier || 'everyday';
                this.showBrainGrid = true;
                this.#render();
              }}
            ></span>
            ${this.lastKaraokeAudio
              ? html`
                  <span style="position:relative;display:inline-block;">
                    <button
                      class="badge"
                      title="Save the last karaoke song"
                      @click=${() => { this.showKaraokeSaveMenu = !this.showKaraokeSaveMenu; this.#render(); }}
                    >
                      💾 Save Song ${this.showKaraokeSaveMenu ? '▴' : '▾'}
                    </button>
                    ${this.showKaraokeSaveMenu
                      ? html`
                          <div class="save-song-menu">
                            <button
                              @click=${() => { this.showKaraokeSaveMenu = false; this.#downloadKaraokeAudio(); this.#render(); }}
                            >
                              ⬇ Save locally (download .mp3)
                            </button>
                            <button
                              @click=${() => { this.showKaraokeSaveMenu = false; this.#saveKaraokeToMemory(); }}
                            >
                              🗂 Save to Skippy's memory
                            </button>
                          </div>
                        `
                      : ''}
                  </span>
                `
              : ''}
            ${(() => {
              if (this.guestMode || !this.fuelData) return '';
              const CYCLE_WARN = 5e12;
              let reasons = [];
              if (this.cycleBalance != null && Number(this.cycleBalance) < CYCLE_WARN) {
                reasons.push(`⚡ Cycles: ${(Number(this.cycleBalance) / 1e12).toFixed(2)}T remaining (warn < 5T)`);
              }
              const or = this.fuelData.openrouter;
              if (or && !or.error) {
                const remaining = Math.max(0, or.totalCredits - or.totalUsage);
                if (remaining < or.totalCredits * 0.2) {
                  reasons.push(`🤖 OpenRouter: $${remaining.toFixed(2)} left of $${or.totalCredits.toFixed(2)}`);
                }
              }
              const tw = this.fuelData.twilio;
              if (tw && !tw.error && parseFloat(tw.balance) < 5) {
                reasons.push(`📡 Twilio: ${tw.currency} ${tw.balance} remaining`);
              }
              if (!reasons.length) return '';
              return html`
                <span
                  @click=${() => { this.showFuelModal = true; this.#render(); }}
                  style="display:inline-block;width:10px;height:10px;border-radius:50%;background:var(--guest-amber);border:1px solid #b45309;box-shadow:0 0 7px rgba(217,119,6,0.8);cursor:pointer;align-self:center;flex-shrink:0;"
                ></span>
                ${this.showFuelModal ? html`
                  <div style="position:fixed;inset:0;background:rgba(0,0,0,0.7);z-index:1000;display:flex;align-items:center;justify-content:center;"
                       @click=${() => { this.showFuelModal = false; this.#render(); }}>
                    <div style="background:#1a1a1a;border:1px solid var(--guest-amber);border-radius:8px;padding:1.2em 1.4em;max-width:340px;width:90%;box-shadow:0 0 20px rgba(217,119,6,0.4);"
                         @click=${(e) => e.stopPropagation()}>
                      <div style="font-weight:bold;color:var(--guest-amber);margin-bottom:0.7em;">⚠ Fuel Low Alert</div>
                      ${reasons.map(r => html`<div style="margin-bottom:0.4em;font-size:0.9em;">${r}</div>`)}
                      <button style="margin-top:0.8em;width:100%;" @click=${() => { this.showFuelModal = false; this.#render(); }}>Dismiss</button>
                    </div>
                  </div>
                ` : ''}
              `;
            })()}
            <button
              class="badge mobile-only"
              style="font-size:1.1em;padding:0.2em 0.5em;"
              @click=${() => { this.showRightDrawer = !this.showRightDrawer; this.showLeftDrawer = false; this.#render(); if (!this.showRightDrawer) document.activeElement?.blur(); }}
              title="Brain &amp; Security"
            >⚙</button>
          </div>
        </header>

        <div class="columns">
        <aside class="col-left ${this.showLeftDrawer ? 'mobile-drawer-open' : ''}">
          <div class="mobile-only" style="flex-direction:column;gap:0.5em;margin-bottom:0.6em;padding-bottom:0.6em;border-bottom:1px solid var(--border-subtle);">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <strong style="letter-spacing:0.05em;">WORKSPACE &amp; CONFIG</strong>
              <button @click=${() => { this.showLeftDrawer = false; this.#render(); document.activeElement?.blur(); }}>✕ Close</button>
            </div>
            ${this.guestMode
              ? html`<button class="badge active" style="width:100%;" @click=${this.#unlockGuestMode}>🔒 Guest Mode Active — tap to unlock</button>`
              : html`<button style="width:100%;" @click=${() => { this.#enableGuestMode(); this.showLeftDrawer = false; }}>Enable Guest Mode</button>`}
          </div>
        <section class="workspace-switcher">
          <select @change=${this.#handleWorkspaceChange}>
            ${this.workspaces
              .filter((w) => 'Active' in w.status)
              .map(
                (w) => html`<option value=${w.id.toString()} ?selected=${w.id.toString() === this.activeWorkspaceId?.toString()}>${w.name}</option>`,
              )}
          </select>
          <button @click=${this.#createWorkspace}>+ New workspace</button>

          ${this.workspaces.some((w) => 'Archived' in w.status) && !this.guestMode
            ? html`
                <details class="archived-workspaces">
                  <summary>Saved in Skippy's memory</summary>
                  <ul>
                    ${this.workspaces
                      .filter((w) => 'Archived' in w.status)
                      .map(
                        (w) => html`
                          <li>
                            ${w.name}
                            <button @click=${() => this.#restoreWorkspace(w.id)}>Reopen</button>
                            <button @click=${() => this.#deleteSavedWorkspace(w.id, w.name)}>Delete forever</button>
                          </li>
                        `,
                      )}
                  </ul>
                </details>
              `
            : ''}

          ${!this.guestMode ? html`
            <details class="workspace-manage">
              <summary>Manage workspace</summary>
              <button
                title="Closes this conversation. Skippy keeps all of it and can bring it up later."
                @click=${this.#archiveActiveWorkspace}
              >
                🧠 Save to Skippy's memory
              </button>
              <button @click=${this.#exportWorkspace} ?disabled=${this.history.length === 0}>
                Export (.md)
              </button>
              <button
                title="Keep this export with your saved files (canister storage, not just a download)"
                @click=${this.#saveWorkspaceExportToMemory}
                ?disabled=${this.history.length === 0}
              >
                🗂 Save Export to files
              </button>
              <button @click=${this.#generateProjectBrief} ?disabled=${this.history.length === 0}>
                Generate Project Brief
              </button>
              <button
                title="Keep the last generated brief with your saved files (canister storage, not just a download)"
                @click=${this.#saveProjectBriefToMemory}
                ?disabled=${!this.lastProjectBrief}
              >
                🗂 Save Brief to files
              </button>
              <button @click=${this.#deleteActiveWorkspaceForever}>Delete forever</button>
              <label style="display:block;margin-top:0.5em;font-size:0.85em;opacity:0.8;" title="Applies to the next Save to memory or Delete forever click on this workspace, whichever happens first">
                <input
                  type="checkbox"
                  ?checked=${this.feedSkippyPersonality}
                  @change=${(e) => { this.feedSkippyPersonality = e.target.checked; }}
                />
                Let this conversation shape Skippy's personality (Critic Loop)
              </label>
            </details>
          ` : ''}
        </section>

        <div class="col-section-title">Configuration</div>

        ${this.guestMode
          ? ''
          : html`
              <details class="fuel-gauge">
                <summary>Fuel &amp; Quotas</summary>
                <p>
                  ICP Cycles: ${this.cycleBalance != null ? `${(Number(this.cycleBalance) / 1e12).toFixed(2)}T` : '...'}
                  <a href="https://nns.ic0.app/" target="_blank" rel="noopener">Top Up</a>
                </p>
                <p>
                  OpenRouter: ${this.fuelData?.openrouter?.error
                    ? `error: ${this.fuelData.openrouter.error}`
                    : this.fuelData?.openrouter
                      ? `$${Math.max(0, this.fuelData.openrouter.totalCredits - this.fuelData.openrouter.totalUsage).toFixed(2)} remaining`
                      : '...'}
                  <a href="https://openrouter.ai/credits" target="_blank" rel="noopener">Top Up</a>
                </p>
                ${this.fuelData?.deepinfra
                  ? html`<p>
                      DeepInfra: ${this.fuelData.deepinfra.error
                        ? `error: ${this.fuelData.deepinfra.error}`
                        : this.fuelData.deepinfra.available != null
                          ? `$${this.fuelData.deepinfra.available.toFixed(2)} remaining`
                          : '...'}
                      <a href="#" @click=${(e) => { e.preventDefault(); this.#openDeepInfraTopup(); }}>Top Up</a>
                    </p>`
                  : ''}
                ${this.fuelData?.twilio && !this.fuelData.twilio.error
                  ? html`<p>
                      Twilio: ${this.fuelData.twilio.currency} ${this.fuelData.twilio.balance}
                      <a href="https://console.twilio.com/us1/billing/manage-billing/billing-overview" target="_blank" rel="noopener">Top Up</a>
                    </p>`
                  : ''}
                <button @click=${this.#refreshFuel}>Refresh</button>
              </details>

            `}

        <details class="workspace-security">
          <summary>Workspace security</summary>
          ${!this.guestMode
            ? html`<p class="status" style="word-break:break-all;">Your Principal: ${this.principalText}</p>`
            : ''}
          <div style="display:flex;gap:0.5em;margin-top:0.5em;">
            <button style="flex:1;" @click=${this.#toggleLexicon} aria-label="Command Lexicon">Commands</button>
            <button style="flex:1;" @click=${this.#toggleManual} aria-label="User Manual">Manual</button>
          </div>
          ${this.guestMode
            ? html`
                <p class="status">🔒 Guest Mode active — brain/persona locked, destructive and admin actions hidden.</p>
                <button @click=${this.#unlockGuestMode}>Unlock (re-authenticate)</button>
                ${this.guestUnlockError ? html`<p class="status">${this.guestUnlockError}</p>` : ''}
              `
            : html`
                <details class="persona-settings">
                  <summary>Profile (name &amp; voice)</summary>
                  <form @submit=${this.#saveProfile}>
                    <label>
                      Name
                      <input name="profileName" type="text" .value=${this.profileName} placeholder="Commander" />
                    </label>
                    <label>
                      Fish Audio Voice ID (reference_id)
                      <input name="profileVoiceId" type="text" .value=${this.profileVoiceId} placeholder="(default voice)" />
                    </label>
                    <button type="submit">Save profile</button>
                  </form>
                </details>

                <details class="voice-id-settings">
                  <summary>Voice recognition (on-device, persona-only)</summary>
                  <p class="status">
                    Auto-tags whether the Commander or an unverified guest appears to be
                    speaking, purely for Skippy's tone — Guest Mode's own lock is the only
                    thing that ever controls real access, unaffected by this. Voiceprint is
                    stored only in this browser's IndexedDB; nothing biometric ever reaches
                    the canister.
                  </p>
                  ${this.voiceActionConfirm === 'delete'
                    ? html`
                        <p class="status">Delete your enrolled voiceprint? This cannot be undone.</p>
                        <div style="display:flex;gap:0.5em;">
                          <button @click=${() => { this.voiceActionConfirm = null; this.#deleteEnrolledVoice(); }}>Yes, confirm</button>
                          <button @click=${() => { this.voiceActionConfirm = null; this.#render(); }}>Cancel</button>
                        </div>
                      `
                    : html`
                        <button @click=${() => { this.voiceCalibrationModal = true; this.#render(); }}>
                          ${this.hasEnrolledVoice ? 'Re-enroll my voice' : 'Enroll my voice'}
                        </button>
                        ${this.hasEnrolledVoice
                          ? html`<button @click=${() => { this.voiceActionConfirm = 'delete'; this.#render(); }}>Delete enrolled voice</button>`
                          : ''}
                        ${this.voiceEnrollmentError ? html`<p class="status">${this.voiceEnrollmentError}</p>` : ''}
                        ${this.hasEnrolledVoice && this.lastSpeakerScore
                          ? html`
                              <p class="status">
                                Last detected: ${this.lastSpeakerScore.isCommander ? 'Commander' : 'Unverified guest'}
                                (score ${this.lastSpeakerScore.score.toFixed(2)})
                              </p>
                            `
                          : ''}
                      `}
                </details>

                <details class="evolution-matrix">
                  <summary>Evolution Matrix</summary>
                  ${this.evolutionProfile
                    ? html`
                        <p>Snark level: ${this.evolutionProfile.snark_level.toFixed(2)}</p>
                        <p>Vendor skepticism: ${this.evolutionProfile.vendor_skepticism.toFixed(2)}</p>
                        <p>Technical precision: ${this.evolutionProfile.technical_precision.toFixed(2)}</p>
                        <p>Proactive interruption: ${this.evolutionProfile.proactive_interruption.toFixed(2)}</p>
                      `
                    : html`<p>Loading...</p>`}
                  <p class="status">
                    Grows naturally from archived workspaces (Critic Loop) and direct in-chat
                    reprimands (Course Correction) — no reset button by design. Clamped to 0.2-0.95.
                  </p>
                  <button @click=${this.#refreshEvolutionLog}>
                    ${this.evolutionLog.length > 0 ? 'Hide recent changes' : 'Show recent changes'}
                  </button>
                  ${this.evolutionLog.length > 0
                    ? html`
                        <ul>
                          ${this.evolutionLog
                            .slice()
                            .reverse()
                            .map(
                              (entry) => html`
                                <li>${new Date(Number(entry.timestamp / 1_000_000n)).toLocaleString()}: ${entry.summary}</li>
                              `,
                            )}
                        </ul>
                      `
                    : ''}
                </details>

                <details class="saved-artifacts">
                  <summary>Skippy's Memory (${this.savedArtifacts.length})</summary>
                  ${this.savedArtifacts.length === 0
                    ? html`<p class="status">Nothing saved yet — use a "Save to Memory"/"Save" button on a karaoke song, export, brief, or code block.</p>`
                    : (() => {
                        // Nesting/folders (backlog since 2026-07-14, "add nesting folders
                        // into the backlog" — user's own instruction, flat list was going
                        // to get long to scroll). Grouped by `kind` since the backend never
                        // branches on that field — it's a free-form tag, so any future kind
                        // not in ARTIFACT_KIND_LABELS just falls back to the raw string
                        // rather than needing a code change here.
                        const groups = new Map();
                        for (const art of this.savedArtifacts) {
                          if (!groups.has(art.kind)) groups.set(art.kind, []);
                          groups.get(art.kind).push(art);
                        }
                        const orderedGroups = [...groups.entries()]
                          .map(([kind, items]) => [
                            kind,
                            items.slice().sort((a, b) => Number(b.created_at) - Number(a.created_at)),
                          ])
                          .sort((a, b) => Number(b[1][0].created_at) - Number(a[1][0].created_at));
                        return orderedGroups.map(
                          ([kind, items]) => html`
                            <details class="artifact-group">
                              <summary>${ARTIFACT_KIND_LABELS[kind] || kind} (${items.length})</summary>
                              <ul>
                                ${items.map((art) => {
                                  const mime = art.mime?.[0] || '';
                                  const isPreviewable = mime.startsWith('audio/') || mime.startsWith('text/');
                                  const isOpen = this.previewArtifact?.id === art.id;
                                  return html`
                                    <li>
                                      <strong>${art.title?.[0] || art.kind}</strong>
                                      <br />
                                      <span class="status">
                                        ${new Date(Number(art.created_at / 1_000_000n)).toLocaleString()}
                                      </span>
                                      ${art.notes?.[0]
                                        ? html`<br /><span class="artifact-note">${art.notes[0]}</span>`
                                        : ''}
                                      ${isPreviewable
                                        ? html`<button @click=${() => this.#previewSavedArtifact(art.id)}>
                                            ${isOpen ? 'Hide' : 'Preview'}
                                          </button>`
                                        : ''}
                                      <button @click=${() => this.#downloadSavedArtifact(art.id)}>Download</button>
                                      <button @click=${() => this.#deleteSavedArtifact(art.id)}>Delete</button>
                                    </li>
                                  `;
                                })}
                              </ul>
                            </details>
                          `,
                        );
                      })()}
                </details>

                <details class="known-facts">
                  <summary>What Skippy Knows (${this.knownFacts.length})</summary>
                  <p class="status">
                    Standing facts Skippy naturally weaves into conversation — pets, family, ongoing
                    projects, likes/dislikes, recurring events. Extracted automatically from conversation
                    every few turns, or add one yourself below. Delete anything you don't want remembered.
                    This is separate from the Evolution Matrix above — that's personality, this is facts.
                  </p>
                  ${(() => {
                    const editing = this.editingKnownFactId !== null
                      ? this.knownFacts.find((f) => f.id === this.editingKnownFactId)
                      : null;
                    const editingFollowUpDate = editing?.follow_up_at?.[0]
                      ? new Date(Number(editing.follow_up_at[0] / 1_000_000n)).toISOString().slice(0, 10)
                      : '';
                    return html`
                      <form @submit=${this.#saveKnownFact}>
                        <label>Fact
                          <input name="factText" type="text" placeholder="Got a new dog, a beagle named Scout" required .value=${editing?.fact ?? ''} />
                        </label>
                        <label>Category
                          ${(() => {
                            const currentCategory = editing?.category?.[0] ?? '';
                            return html`
                              <select name="factCategory">
                                <option value="" ?selected=${currentCategory === ''}>(none)</option>
                                <option value="pets" ?selected=${currentCategory === 'pets'}>Pets</option>
                                <option value="family" ?selected=${currentCategory === 'family'}>Family/relationships</option>
                                <option value="project" ?selected=${currentCategory === 'project'}>Ongoing project</option>
                                <option value="preference" ?selected=${currentCategory === 'preference'}>Like/dislike</option>
                                <option value="recurring_event" ?selected=${currentCategory === 'recurring_event'}>Recurring event</option>
                              </select>
                            `;
                          })()}
                        </label>
                        <label>Follow up on (optional)
                          <input name="factFollowUp" type="date" .value=${editingFollowUpDate} />
                        </label>
                        <div style="display:flex;gap:0.5em;margin-top:0.4em;">
                          <button type="submit">${editing ? 'Save changes' : '+ Add fact'}</button>
                          ${editing ? html`<button type="button" @click=${this.#cancelEditKnownFact}>Cancel</button>` : ''}
                        </div>
                      </form>
                    `;
                  })()}
                  <ul>
                    ${this.knownFacts.map(
                      (f) => html`
                        <li style="margin:0.5em 0;">
                          <div>
                            ${f.fact}
                            ${f.category?.[0] ? html`<span class="status"> · ${f.category[0]}</span>` : ''}
                            ${f.follow_up_at?.[0]
                              ? html`<span class="status"> · follow up ${new Date(Number(f.follow_up_at[0] / 1_000_000n)).toLocaleDateString()}</span>`
                              : ''}
                          </div>
                          <div style="display:flex;gap:0.4em;">
                            <button @click=${() => this.#editKnownFact(f.id)}>Edit</button>
                            <button @click=${() => this.#deleteKnownFact(f.id)}>Delete</button>
                          </div>
                        </li>
                      `,
                    )}
                  </ul>
                </details>

                <details class="emergency-archive">
                  <summary>Emergency Audio Archive (${this.emergencyList.length})</summary>
                  <p class="status">
                    Every household Guardian Emergency (either of you), with the recorded audio evidence
                    — permanent, append-only canister storage. Real emergencies can never be deleted, by
                    design. Mark a practice/test trigger as a test to unlock a real delete for that one
                    entry only. Audio recorded before 2026-07-27 may be truncated to the first ~2 seconds
                    of each 10-second segment (a real archival bug, fixed going forward — see CLAUDE.md).
                  </p>
                  ${this.emergencyList.length === 0
                    ? html`<p class="status">No emergencies recorded yet.</p>`
                    : html`
                        <ul>
                          ${[...this.emergencyList]
                            .sort((a, b) => Number(b.started_at - a.started_at))
                            .map((ev) => {
                              const isOpen = this.expandedEmergencyId === ev.id;
                              const isTest = ev.is_test?.[0] === true;
                              return html`
                                <li style="margin:0.5em 0;">
                                  <div>
                                    ${new Date(Number(ev.started_at / 1_000_000n)).toLocaleString()}
                                    ${isTest ? html`<span class="status"> · marked as test</span>` : ''}
                                    <button @click=${() => this.#toggleEmergencyExpand(ev.id)}>
                                      ${isOpen ? 'Hide' : 'View audio'}
                                    </button>
                                    <button @click=${() => this.#toggleEmergencyTestFlag(ev)}>
                                      ${isTest ? 'Unmark test' : 'Mark as test'}
                                    </button>
                                    ${isTest
                                      ? html`<button @click=${() => this.#deleteEmergency(ev)}>Delete</button>`
                                      : ''}
                                  </div>
                                  ${isOpen
                                    ? this.emergencyAudioLoading
                                      ? html`<p class="status">Loading...</p>`
                                      : this.emergencyAudioChunks.length === 0
                                        ? html`<p class="status">No audio was recorded for this emergency.</p>`
                                        : html`
                                            <ol>
                                              ${this.emergencyAudioChunks.map(
                                                (chunk, i) => html`
                                                  <li style="margin:0.4em 0;">
                                                    <div class="status">
                                                      ${new Date(Number(chunk.created_at / 1_000_000n)).toLocaleTimeString()}
                                                    </div>
                                                    <audio controls src=${chunk.url}></audio>
                                                    <button @click=${() => this.#downloadEmergencyChunk(ev.id, chunk, i)}>
                                                      Download
                                                    </button>
                                                  </li>
                                                `,
                                              )}
                                            </ol>
                                          `
                                    : ''}
                                </li>
                              `;
                            })}
                        </ul>
                      `}
                </details>
              `}
        </details>

        ${this.guestMode
          ? ''
          : html`
        <details class="tactical-roster">
          <summary>Tactical Roster</summary>
          <p class="status">
            Addressing/tone only — never changes active permissions. Whatever Guest Mode (above)
            currently restricts stays restricted no matter who's registered here.
          </p>
          ${this.activeRosterProfile
            ? html`
                <p class="status">
                  Currently speaking with: <strong>${this.activeRosterProfile.name}</strong>
                  ${this.activeRosterProfile.role?.[0] ? ` (${this.activeRosterProfile.role[0]})` : ''}
                  <button @click=${this.#clearActiveRosterProfile}>Clear</button>
                </p>
              `
            : ''}
          ${(() => {
            const editing = this.editingRosterId !== null
              ? this.rosterProfiles.find((p) => p.id === this.editingRosterId)
              : null;
            return html`
              <form @submit=${this.#saveRosterProfile}>
                <label>Name/Callsign
                  <input name="rosterName" type="text" placeholder="Lisa" required .value=${editing?.name ?? ''} />
                </label>
                <label>Voice Trigger Phrase
                  <input name="rosterTrigger" type="text" placeholder="it's lisa" required .value=${editing?.trigger_phrase ?? ''} />
                </label>
                <label>Role/Significance
                  <input name="rosterRole" type="text" placeholder="Insurance adjuster" .value=${editing?.role?.[0] ?? ''} />
                </label>
                <label>Notes for Skippy
                  <textarea name="rosterNotes" rows="3" placeholder="Likes the color blue, hates stormy weather, prefers direct answers..."
                    style="width:100%;margin-top:0.3em;">${editing?.notes?.[0] ?? ''}</textarea>
                </label>
                <div style="display:flex;gap:0.5em;margin-top:0.4em;">
                  <button type="submit">${editing ? 'Save changes' : '+ Add profile'}</button>
                  ${editing ? html`<button type="button" @click=${this.#cancelEditRoster}>Cancel</button>` : ''}
                </div>
              </form>
            `;
          })()}
          <ul>
            ${this.rosterProfiles.map(
              (p) => html`
                <li style="margin:0.5em 0;">
                  <div><strong>${p.name}</strong> — "${p.trigger_phrase}"${p.role?.[0] ? ` · ${p.role[0]}` : ''}</div>
                  ${p.notes?.[0] ? html`<div class="status" style="margin:0.2em 0 0.3em;">${p.notes[0]}</div>` : ''}
                  <div style="display:flex;gap:0.4em;">
                    <button @click=${() => this.#editRosterProfile(p.id)}>Edit</button>
                    <button @click=${() => this.#deleteRosterProfile(p.id)}>Delete</button>
                  </div>
                </li>
              `,
            )}
          </ul>
        </details>

        <details class="tactical-roster">
          <summary>Contacts (${this.contacts.length})</summary>
          <p class="status">
            Private by default — a contact is only visible to your partner if you check "Share."
            Email addresses are always typed here, never dictated by voice.
          </p>
          ${(() => {
            const editing = this.editingContactId !== null
              ? this.contacts.find((c) => c.id === this.editingContactId)
              : null;
            return html`
              <form @submit=${this.#saveContact}>
                <label>Name
                  <input name="contactName" type="text" placeholder="Jane" required .value=${editing?.name ?? ''} />
                </label>
                <label>Email
                  <input name="contactEmail" type="email" placeholder="jane@example.com" required .value=${editing?.email ?? ''} />
                </label>
                <label>Relationship
                  <input name="contactRelationship" type="text" placeholder="wife" .value=${editing?.relationship?.[0] ?? ''} />
                </label>
                <label>Company
                  <input name="contactCompany" type="text" placeholder="Ace Plumbing" .value=${editing?.company?.[0] ?? ''} />
                </label>
                <label>Keywords (comma-separated)
                  <input name="contactKeywords" type="text" placeholder="plumber, plumbing, pipes" .value=${(editing?.keywords?.[0] ?? []).join(', ')} />
                </label>
                <label style="display:flex;align-items:center;gap:0.4em;">
                  <input name="contactShared" type="checkbox" ?checked=${editing?.shared ?? false} />
                  Share with partner
                </label>
                <div style="display:flex;gap:0.5em;margin-top:0.4em;">
                  <button type="submit">${editing ? 'Save changes' : '+ Add contact'}</button>
                  ${editing ? html`<button type="button" @click=${this.#cancelEditContact}>Cancel</button>` : ''}
                </div>
              </form>
            `;
          })()}
          <ul>
            ${this.contacts.map((c) => {
              const isMine = c.owner?.toText?.() === this.principalText;
              return html`
                <li style="margin:0.5em 0;">
                  <div>
                    <strong>${c.name}</strong> — ${c.email}
                    ${c.relationship?.[0] ? ` · ${c.relationship[0]}` : ''}
                    ${c.company?.[0] ? ` · ${c.company[0]}` : ''}
                    ${!isMine ? html`<span class="section-id"> (shared)</span>` : ''}
                    ${isMine && c.shared ? html`<span class="section-id"> (shared with partner)</span>` : ''}
                  </div>
                  ${c.keywords?.[0]?.length ? html`<div class="status" style="margin:0.2em 0 0.3em;">${c.keywords[0].join(', ')}</div>` : ''}
                  ${isMine
                    ? html`
                        <div style="display:flex;gap:0.4em;">
                          <button @click=${() => this.#editContact(c.id)}>Edit</button>
                          <button @click=${() => this.#deleteContact(c.id)}>Delete</button>
                        </div>
                      `
                    : ''}
                </li>
              `;
            })}
          </ul>
        </details>
        `}
          <div class="mobile-only" style="margin-top:1em;padding-top:0.8em;border-top:1px solid var(--border-subtle);">
            <button style="width:100%;opacity:0.7;" @click=${this.#logout}>Log Out</button>
          </div>
        </aside>

        <section class="col-center">
        <div class="conversation-transcript" id="transcript-scroll">
          ${this.previewArtifact
            ? html`
                <div class="manual-browser-header">
                  <strong>${this.savedArtifacts.find((a) => a.id === this.previewArtifact.id)?.title?.[0] || 'Preview'}</strong>
                  <button @click=${() => this.#previewSavedArtifact(this.previewArtifact.id)}>← Back to chat</button>
                </div>
                ${this.previewArtifact.kind === 'audio'
                  ? html`<audio controls src=${this.previewArtifact.url} class="artifact-preview-audio"></audio>`
                  : html`<pre class="artifact-preview-text">${this.previewArtifact.content}</pre>`}
              `
            : this.manualBrowserOpen
            ? html`
                <div class="manual-browser-header">
                  <strong>${this.selectedManual}</strong> (${this.sections.length} section${this.sections.length === 1 ? '' : 's'})
                  <button @click=${this.#closeManualBrowser}>← Back to chat</button>
                </div>
                ${this.sections.length === 0
                  ? html`<p class="status">Nothing in this manual yet.</p>`
                  : html`
                      <ul class="note-list">
                        ${this.sections.map(
                          (section) => html`
                            <li>
                              <strong>${section.title}</strong>
                              <span class="section-id">(${section.section})</span>
                              ${this.guestMode
                                ? ''
                                : html`<button @click=${() => this.#deleteSection(section.id)}>Delete</button>`}
                              <p>${section.content}</p>
                            </li>
                          `,
                        )}
                      </ul>
                    `}
              `
            : this.history.length === 0
              ? html`<p class="status">No messages yet in this workspace.</p>`
              : this.history.map(
                  (msg) => html`
                    <div class="transcript-message ${msg.role}">
                      <strong>${msg.role === 'user' ? 'You' : 'Skippy'}:</strong>
                      ${msg.imageDataUrl
                        ? html`
                            <img
                              src=${msg.imageDataUrl}
                              alt="attached photo"
                              style="max-width:200px;max-height:200px;display:block;border-radius:4px;margin:0.3em 0;"
                            />
                            <span class="status" style="font-size:0.75em;">(not saved after reload — only Skippy's reply is)</span>
                          `
                        : ''}
                      ${msg.compressed
                        ? html`<span class="status" style="font-style:italic;">(earlier reply, condensed for memory — original wording not retained)</span>`
                        : msg.role === 'assistant'
                          ? renderSkippyMessage(msg.content, (code, lang) => this.#saveCodeToMemory(code, lang))
                          : html`<span>${msg.content}</span>`}
                    </div>
                  `,
                )}
        </div>

        <div class="input-deck">
          ${micUnsupported
            ? html`<p class="status">
                Voice dictation isn't supported in this browser — try Chrome.
              </p>`
            : html`
                <section class="mic-controls desktop-only">
                  <button
                    class="mic-button ${this.state}"
                    @click=${this.state === 'idle' ? this.#startListening : this.#stopListening}
                  >
                    ${this.state === 'idle' ? '🎙️ Start Listening' : 'Stop Listening'}
                  </button>
                  <button
                    @click=${this.#silence}
                    ?disabled=${!this.isSpeaking && this.statusMessage !== 'Skippy is thinking...'}
                  >
                    ✋ Stop
                  </button>
                  <span class="status">${this.#statusText()}</span>
                </section>

                ${this.pendingGmailLink
                  ? html`
                      <section class="mic-controls desktop-only">
                        <button @click=${this.#openPendingGmailLink}>
                          📧 Open in Gmail (addressed to ${this.pendingGmailLink.contactName})
                        </button>
                      </section>
                    `
                  : ''}

                ${this.state === 'dictating'
                  ? html`
                      <section class="dictation">
                        <p class="transcript">
                          ${this.noteBuffer} <em>${this.liveTranscript}</em>
                        </p>
                        <button @click=${this.#saveNote}>Stop &amp; Save</button>
                        <button @click=${this.#cancelDictation}>Cancel</button>
                      </section>
                    `
                  : ''}

                ${this.statusMessage
                  ? html`<p class="status">${this.statusMessage}</p>`
                  : ''}
              `}

          <form class="text-input" @submit=${this.#sendTextMessage}>
            <div style="display:flex;gap:0.5em;">
              <button
                type="button"
                class=${this.manualNoteMode ? 'note-mode-toggle active' : 'note-mode-toggle'}
                style="flex:1;"
                @click=${this.#toggleNoteMode}
              >${this.manualNoteMode ? 'Notes: ON' : 'Notes'}</button>
              <button
                type="button"
                class="${this.voiceMuted ? 'note-mode-toggle active' : 'note-mode-toggle'}"
                style="flex:1;"
                @click=${this.#toggleVoiceMuted}
              >${this.voiceMuted ? '🔇 Muted' : 'Mute'}</button>
              ${
                // "Skippy Eyes" — hidden in Guest/Emergency/Ghost Mode. Ghost
                // Mode's whole point is a silent, hidden-screen state that an
                // interactive attach UI would defeat; emergencyActive isn't
                // the moment for casual photo questions; Guest Mode already
                // hides every cost/behavior-escalating action client-side
                // (the same enforcement model every other Guest Mode
                // restriction in this app uses), and a forced paid Heavy
                // Hitter call is exactly that kind of escalation.
                !this.guestMode && !this.emergencyActive && !this.ghostMode
                  ? html`
                      <label class="note-mode-toggle" style="flex:1;text-align:center;cursor:pointer;">
                        ${this.imageCompressing ? '...' : this.pendingImage ? '📷 ✓' : '📷 Attach'}
                        <!-- Real bug found on a real device 2026-08-05: display:none on a
                             file input inside its <label> registers the tap (visible button
                             press) but silently fails to open the native picker on some
                             mobile browsers — the label-click delegation to a display:none
                             input doesn't reliably fire the file dialog. Fixed with the
                             standard visually-hidden-but-still-in-layout technique instead
                             (absolute + 1px + clip), which keeps the input genuinely
                             interactive while remaining invisible. -->
                        <input
                          type="file"
                          accept="image/*"
                          capture="environment"
                          style="position:absolute;width:1px;height:1px;padding:0;margin:-1px;overflow:hidden;clip:rect(0,0,0,0);white-space:nowrap;border:0;"
                          ?disabled=${this.imageCompressing}
                          @click=${this.#handlePhotoPickerOpening}
                          @change=${this.#handleImageAttach}
                        />
                      </label>
                    `
                  : ''
              }
            </div>
            ${this.pendingImage
              ? html`
                  <div style="display:flex;align-items:center;gap:0.6em;margin:0.4em 0;">
                    <img
                      src=${this.pendingImage.dataUrl}
                      style="max-width:56px;max-height:56px;border-radius:4px;"
                    />
                    <span class="status" style="flex:1;">${this.pendingImage.fileName}</span>
                    <button type="button" @click=${this.#clearPendingImage}>Remove</button>
                  </div>
                `
              : ''}
            <textarea
              name="textInput"
              rows="3"
              placeholder=${this.manualNoteMode
                ? 'Note mode: type and press Enter to save (no chat, no voice)...'
                : 'Type to Skippy (e.g. for meetings)...'}
              @keydown=${this.#handleTextareaKeydown}
            ></textarea>
            <button type="submit">${this.manualNoteMode ? 'Save Note' : 'Send'}</button>
          </form>

          <section class="mic-controls desktop-only">
            <button @click=${this.#toggleVoiceMuted}>
              ${this.voiceMuted ? '🔇 Muted (text only)' : '🔊 Mute'}
            </button>
            <button @click=${this.#clearHistory} ?disabled=${this.history.length === 0 || this.guestMode}>
              Clear history
            </button>
          </section>

          ${this.operationalMode === 'tactical' && !this.emergencyActive && !this.guestMode
            ? html`
                <button
                  style="background: #b91c1c; color: white; font-weight: bold; padding: 12px; width: 100%;"
                  @click=${this.#openEmergencyConfirm}
                >
                  EMERGENCY PANIC
                </button>
              `
            : ''}
          ${this.voiceCalibrationModal
            ? html`
                <div style="position: fixed; inset: 0; background: rgba(0,0,0,0.75); display: flex; align-items: center; justify-content: center; z-index: 2000;">
                  <div style="background: var(--bg-dark-armor, #1a1a2e); color: var(--text-brushed-aluminum, #d1d5db); padding: 28px 32px; border-radius: 6px; max-width: 520px; width: 90%; border: 1px solid var(--border-strong, #374151);">
                    <h2 style="margin:0 0 0.5em;">${this.hasEnrolledVoice ? 'Re-enroll Voice' : 'Enroll Voice'}</h2>
                    <p style="margin:0 0 1em;font-size:0.95em;opacity:0.85;">
                      Read the passage below out loud at your normal pace and tone.
                      ${this.voiceEnrollmentActive
                        ? 'This screen will close automatically once enough data has been collected — keep reading until it does.'
                        : 'Click Start when ready.'}
                    </p>
                    <blockquote style="border-left:3px solid var(--accent-cyan,#00e5ff);margin:0 0 1.2em;padding:0.6em 1em;font-size:1.1em;line-height:1.8;font-style:normal;">
                      The morning light came through the window slowly, casting long shadows across
                      the floor. She poured a cup of coffee and sat down at the kitchen table,
                      thinking about everything that needed to happen before noon. Outside, the wind
                      moved through the trees in long, steady waves. A dog barked somewhere down the
                      road, then went quiet. It was the kind of morning where nothing felt urgent,
                      and that was perfectly fine. The forecast called for rain by evening, but for
                      now the sky was clear and the air had that sharp, clean smell that follows a
                      cold night.
                    </blockquote>
                    ${this.voiceEnrollmentActive
                      ? html`
                          <p style="margin:0 0 0.5em;font-size:0.9em;">
                            ${this.voiceEnrollmentPhase === 'loading-model'
                              ? `Downloading model... ${this.voiceEnrollmentProgress.toFixed(0)}%`
                              : this.voiceEnrollmentPhase === 'initializing-model'
                              ? 'Model downloaded — waking it up now. This step has no real progress to report and can take several minutes on a fresh install, even sitting at 100%. It is not stuck, just chewing through one-time setup.'
                              : `Enrolling... ${this.voiceEnrollmentProgress.toFixed(0)}% — keep reading`}
                          </p>
                          <div style="height:6px;background:#374151;border-radius:3px;overflow:hidden;">
                            ${this.voiceEnrollmentPhase === 'initializing-model'
                              ? html`<div class="voice-init-bar"></div>`
                              : html`<div style="height:100%;width:${this.voiceEnrollmentProgress.toFixed(0)}%;background:var(--accent-cyan,#00e5ff);border-radius:3px;transition:width 0.3s;"></div>`}
                          </div>
                        `
                      : html`
                          <div style="display:flex;gap:0.75em;margin-top:0.5em;">
                            <button @click=${this.#startVoiceEnrollment}>Start</button>
                            <button @click=${() => { this.voiceCalibrationModal = false; this.#render(); }}>Cancel</button>
                          </div>
                          ${this.voiceEnrollmentError ? html`<p class="status" style="margin-top:0.5em;">${this.voiceEnrollmentError}</p>` : ''}
                        `}
                  </div>
                </div>
              `
            : ''}
          ${this.showBrainGrid
            ? (() => {
                // 2026-07-18 — the modal used to only ever show whichever
                // tier most recently actually answered (this.brainTiers,
                // populated as a side effect of the last /respond call), so
                // Heavy Hitter's peers were invisible unless a Heavy Hitter
                // response happened to fire first. Now independently
                // switchable via viewedBrainTier: if it matches
                // brainTiersTier AND a real response exists, show the real
                // live status (in use/standby/unavailable) from the last
                // response; otherwise build a "cold" base from the static
                // label list above (accurate for standby — nothing's run
                // yet, so nothing can be "in use"/"unavailable"), just
                // without real usage data for a tier that hasn't answered
                // this session. This no longer requires this.brainTiers to
                // exist at all — the cold view works from a fresh restart,
                // before Skippy has answered anything.
                const isSteelRain = this.viewedBrainTier === 'steel_rain';
                const isLiveTier = !isSteelRain && this.brainTiers && this.viewedBrainTier === this.brainTiersTier;
                const baseTiers = isLiveTier
                  ? this.brainTiers
                  : (this.viewedBrainTier === 'heavy_hitter' ? HEAVY_HITTER_PEER_LABELS : EVERYDAY_PEER_LABELS).map(
                      (label) => ({ label, status: 'standby' }),
                    );
                // Found 2026-07-18: the live branch above used to render
                // straight from the frozen brainTiers snapshot, so clicking
                // Skip/Enable genuinely toggled the underlying localStorage
                // state (confirmed working) but the row's displayed status
                // never visually updated, since brainTiers itself is never
                // touched by a toggle — only overwritten wholesale by the
                // next real /respond call. Made disabled/enabled status
                // ALWAYS recompute fresh from the current disabled-peers
                // list on every render, live tier or not, so a click is
                // visible immediately. Falls back to 'standby' rather than
                // trusting a stale 'disabled' from the snapshot once a peer
                // has just been re-enabled — the snapshot has no way to know
                // the peer's true current active/unavailable state without
                // a fresh response, so standby is the honest best guess.
                const currentlyDisabled = this.viewedBrainTier === 'heavy_hitter' ? this.disabledHeavyHitterPeers : this.disabledEverydayPeers;
                const displayedTiers = isSteelRain
                  ? STEEL_RAIN_DISPLAY.map((t) => ({ ...t, status: 'standby' }))
                  : baseTiers.map((t) => ({
                      ...t,
                      status: currentlyDisabled.includes(t.label) ? 'disabled' : (t.status === 'disabled' ? 'standby' : t.status),
                    }));
                // "Test this brain" (2026-07-19) — real reachability check via
                // /api/brain-health-check, not just configuration. Steel
                // Rain's list has intentional duplicate labels across rounds
                // (same model reused in round2 and last-resort); a shared
                // result keyed by label alone is correct here, not a bug —
                // it IS the same model. testAllLabels dedupes for the batch
                // button so "Test All" doesn't fire the same call twice.
                const testAllLabels = [...new Set(displayedTiers.map((t) => t.label))];
                const renderTestCell = (label) => {
                  const result = this.brainHealthResults[`${this.viewedBrainTier}::${label}`];
                  return html`
                    <td style="padding:6px 8px;text-align:right;white-space:nowrap;">
                      ${result === 'testing'
                        ? html`<span style="opacity:0.6;font-size:0.85em;">testing…</span>`
                        : result?.ok
                          ? html`<span style="color:#22c55e;font-size:0.85em;" title="Reachable just now">✅ ${result.latencyMs}ms</span>`
                          : result
                            ? html`<span style="color:#ef4444;font-size:0.85em;" title="${result.error || 'unreachable'}">❌ failed</span>`
                            : ''}
                      <button
                        style="font-size:0.8em;padding:2px 6px;margin-left:6px;"
                        title="Fire a real, tiny completion call to confirm this brain is reachable right now"
                        @click=${() => this.#testBrain(this.viewedBrainTier, label)}
                      >Test</button>
                    </td>
                  `;
                };
                return html`
                <div style="position:fixed;inset:0;background:rgba(0,0,0,0.75);display:flex;align-items:center;justify-content:center;z-index:2000;"
                     @click=${(e) => { if (e.target === e.currentTarget) { this.showBrainGrid = false; this.#render(); } }}>
                  <div style="background:var(--bg-dark-armor,#1a1a2e);color:var(--text-brushed-aluminum,#d1d5db);padding:28px 32px;border-radius:6px;max-width:480px;width:90%;border:1px solid var(--border-strong,#374151);">
                    <div style="display:flex;align-items:center;justify-content:space-between;margin-bottom:1em;">
                      <h2 style="margin:0;font-size:1.1em;letter-spacing:0.05em;">AI Brain Cascade</h2>
                      <button
                        title="Steel Rain (tactical/focus) fallback brains — read-only, verify what's configured"
                        style="font-size:0.75em;padding:3px 8px;opacity:${isSteelRain ? '1' : '0.45'};color:#9ca3af;border-color:#4b5563;"
                        @click=${() => { this.viewedBrainTier = 'steel_rain'; this.#render(); }}
                      >⛨ Fallback</button>
                    </div>
                    <div style="display:flex;align-items:center;justify-content:space-between;gap:0.5em;margin-bottom:1em;">
                      <div style="display:flex;gap:0.5em;">
                        <button
                          style="${this.viewedBrainTier === 'everyday' ? 'font-weight:600;text-decoration:underline;' : 'opacity:0.6;'}"
                          @click=${() => { this.viewedBrainTier = 'everyday'; this.#render(); }}
                        >Everyday</button>
                        <button
                          style="${this.viewedBrainTier === 'heavy_hitter' ? 'font-weight:600;text-decoration:underline;' : 'opacity:0.6;'}"
                          @click=${() => { this.viewedBrainTier = 'heavy_hitter'; this.#render(); }}
                        >Heavy Hitter</button>
                      </div>
                      <button
                        style="font-size:0.8em;padding:3px 8px;"
                        title="Test every brain shown below right now"
                        @click=${() => this.#testAllBrains(this.viewedBrainTier, testAllLabels)}
                      >Test All</button>
                    </div>
                    ${isSteelRain
                      ? html`<p style="margin:0 0 0.8em;font-size:0.8em;opacity:0.6;">Tactical/focus mode's emergency fallback brains (Steel Rain) — informational only, nothing here can be individually skipped/enabled.</p>`
                      : !isLiveTier
                        ? html`<p style="margin:0 0 0.8em;font-size:0.8em;opacity:0.6;">Hasn't answered yet this session — showing standby/disabled only, no live "in use" status.</p>`
                        : ''}
                    <table style="width:100%;border-collapse:collapse;font-size:0.9em;">
                      <thead>
                        <tr style="border-bottom:1px solid var(--border-strong,#374151);">
                          <th style="text-align:left;padding:4px 8px;opacity:0.6;font-weight:500;">${isSteelRain ? 'Round' : 'Tier'}</th>
                          <th style="text-align:left;padding:4px 8px;opacity:0.6;font-weight:500;">AI Brain</th>
                          ${isSteelRain ? '' : html`<th style="text-align:right;padding:4px 8px;opacity:0.6;font-weight:500;">Status</th>`}
                          ${isSteelRain ? '' : html`<th style="padding:4px 8px;"></th>`}
                          <th style="padding:4px 8px;"></th>
                        </tr>
                      </thead>
                      <tbody>
                        ${displayedTiers.map((t, i) => isSteelRain
                          ? html`
                              <tr style="border-bottom:1px solid rgba(55,65,81,0.4);">
                                <td style="padding:6px 8px;opacity:0.5;font-size:0.85em;">${t.round}</td>
                                <td style="padding:6px 8px;">${t.label}</td>
                                ${renderTestCell(t.label)}
                              </tr>
                            `
                          : html`
                          <tr style="border-bottom:1px solid rgba(55,65,81,0.4);${t.status === 'active' ? 'background:rgba(59,130,246,0.1);' : ''}">
                            <td style="padding:6px 8px;opacity:0.5;">T${i + 1}</td>
                            <td style="padding:6px 8px;${t.status === 'unavailable' || t.status === 'disabled' ? 'opacity:0.4;text-decoration:line-through;' : ''}">${t.label}</td>
                            <td style="padding:6px 8px;text-align:right;">
                              ${t.status === 'active'
                                ? html`<span style="color:#3b82f6;font-weight:600;">In Use</span>`
                                : t.status === 'unavailable'
                                  ? html`<span style="color:#ef4444;opacity:0.7;">Unavailable</span>`
                                  : t.status === 'disabled'
                                    ? html`<span style="opacity:0.35;">Disabled</span>`
                                    : html`<span style="opacity:0.35;">Standby</span>`}
                            </td>
                            <td style="padding:6px 8px;text-align:right;">
                              <button
                                style="font-size:0.85em;padding:2px 8px;"
                                title="${t.status === 'disabled' ? 'Re-enable this brain' : 'Skip this brain for now'}"
                                @click=${() => this.#togglePeer(this.viewedBrainTier, t.label)}
                              >${t.status === 'disabled' ? 'Enable' : 'Skip'}</button>
                            </td>
                            ${renderTestCell(t.label)}
                          </tr>
                        `)}
                      </tbody>
                    </table>
                    <p style="margin:0.8em 0 0;font-size:0.72em;opacity:0.45;">Test = reachable right now, not a guarantee it stays up a moment later under real load.</p>
                    <div style="margin-top:0.75em;text-align:right;">
                      <button @click=${() => { this.showBrainGrid = false; this.#render(); }}>Close</button>
                    </div>
                  </div>
                </div>
              `;
              })()
            : ''}
          ${this.emergencyConfirmOpen
            ? html`
                <div style="position: fixed; inset: 0; background: rgba(0,0,0,0.7); display: flex; align-items: center; justify-content: center; z-index: 2000;">
                  <div style="background: white; color: black; padding: 24px; border-radius: 4px; max-width: 320px; text-align: center;">
                    <h2>TRIGGER EMERGENCY DISPATCH?</h2>
                    <p>This sends your live GPS location and a live audio link to your emergency contacts, and starts silent ambient recording.</p>
                    <button
                      style="background: #b91c1c; color: white; font-weight: bold; padding: 12px 24px;"
                      @click=${this.#triggerEmergencyDispatch}
                    >
                      YES, CONFIRM
                    </button>
                    <button @click=${this.#closeEmergencyConfirm}>Cancel</button>
                  </div>
                </div>
              `
            : ''}
          ${this.emergencyActive
            ? html`<p class="status">🚨 Emergency dispatch active. Say "Skippy, stand down" to end it.</p>`
            : ''}
        </div>

        <div class="mobile-dock">
          <button
            class="dock-voice mic-button ${this.state}"
            @click=${this.state === 'idle' ? this.#startListening : this.#stopListening}
          >
            ${this.state === 'idle' ? '🎙️ Listen' : '⏹ Stop'}
          </button>
          <button
            class="dock-stop"
            @click=${this.#silence}
            ?disabled=${!this.isSpeaking && this.statusMessage !== 'Skippy is thinking...'}
            title="Stop speaking / cancel"
          >✋</button>
          <button
            class="dock-sr ${this.operationalMode === 'tactical' ? 'active' : ''}"
            title="Tap: toggle Steel Rain. Long-press: jump straight to Emergency Panic."
            @pointerdown=${this.#handleDockSrPointerDown}
            @pointerup=${this.#handleDockSrPointerUp}
            @pointercancel=${this.#handleDockSrPointerUp}
            @click=${this.#handleDockSrClick}
          >⚡ ${this.operationalMode === 'tactical' ? 'Normal' : 'Steel Rain'}</button>
        </div>
        </section>

        <aside class="col-right ${this.showRightDrawer ? 'mobile-drawer-open' : ''}">
          <div class="mobile-only" style="flex-direction:column;gap:0.5em;margin-bottom:0.8em;padding-bottom:0.7em;border-bottom:1px solid var(--border-subtle);">
            <div style="display:flex;align-items:center;justify-content:space-between;">
              <strong style="letter-spacing:0.05em;">BRAIN &amp; SECURITY</strong>
              <button @click=${() => { this.showRightDrawer = false; this.#render(); document.activeElement?.blur(); }}>✕ Close</button>
            </div>
            <div style="display:flex;gap:0.5em;flex-wrap:wrap;">
              <button
                class="badge ${this.voiceMode === 'premium' ? 'active' : ''}"
                style="flex:1;"
                @click=${this.#toggleVoiceMode}
                ?disabled=${this.voiceMuted || this.guestMode}
              >Voice: ${this.voiceMode === 'premium' ? 'Premium 🎙' : 'Economy 💬'}</button>
              ${this.guestMode ? '' : html`
                <button
                  class="badge ${this.superBrainLocked ? 'active' : ''}"
                  style="flex:1;"
                  @click=${() => this.#setSuperBrainLock(!this.superBrainLocked)}
                >Super Brain: ${this.superBrainLocked ? 'ON 🧠' : 'OFF 🧠'}</button>
              `}
            </div>
          </div>
        <div class="col-right-feature">
          <span class="logo-badge">
            <img src="/bad-marine-logo.png" alt="Bad Marine LLC" />
            <span class="logo-eye ${liveBrainState} mode-${this.operationalMode}${this.guestMode ? ' guest-drained' : ''}"></span>
            <span class="logo-llc">LLC</span>
          </span>
        </div>
        ${!this.guestMode && !this.emergencyActive
          ? html`<button class="covert-panic desktop-only" @click=${this.#openEmergencyConfirm}></button>`
          : ''}
        <details class="notes-popout">
            <summary>Neo Skin</summary>
            <select @change=${this.#handleManualChange}>
              ${this.manualOptions.map(
                // Explicit ?selected per-option rather than .value on the
                // <select> itself — found 2026-07-18: setting .value on the
                // parent is a known lit-html gotcha that can silently fail
                // to force the right option (runs before <option> children
                // are attached), leaving the dropdown visually showing the
                // wrong manual while this.selectedManual is actually correct
                // underneath (confirmed live: the opened manual's real name
                // and section count were right, only the dropdown lied).
                (name) => html`<option value=${name} ?selected=${name === this.selectedManual}>${name}</option>`,
              )}
            </select>
            <button @click=${this.#refreshSections}>Open</button>
            ${this.manualBrowserOpen
              ? html`<button @click=${this.#closeManualBrowser}>Close</button>`
              : ''}
            <label class="upload-manual">
              Upload (.txt/.md/.pdf/.docx) →
              <input type="file" accept=".txt,.md,.pdf,.docx" @change=${this.#uploadManualFile} />
            </label>
            <div class="upload-url">
              Or drop a URL →
              <input type="url" id="manual-url-input" placeholder="https://..." />
              <button @click=${this.#uploadManualFromUrl}>Upload</button>
            </div>
            ${this.guestMode
              ? ''
              : html`
                  <details class="danger-zone">
                    <summary>⚠ Delete manual</summary>
                    <button @click=${this.#deleteManual}>Delete entire manual</button>
                  </details>
                `}
            <!-- Section list itself moved into the center column (2026-07-18) —
                 "Open" now takes over Skippy's main text window for a bigger,
                 easier-to-read view; this panel just holds the controls. -->
        </details>

        <details class="workspace-context">
          <summary>Scratchpad &amp; pinned manuals</summary>
          <form @submit=${this.#saveScratchpad}>
            <label>
              Pinned notes (case numbers, constraints — included on every reply this session)
              <textarea name="scratchpadText" rows="3" .value=${this.#activeWorkspace()?.scratchpad?.[0] ?? ''}></textarea>
            </label>
            <button type="submit">Save scratchpad</button>
          </form>
          <fieldset class="manual-mapping">
            <legend>Manuals pinned to this project (visual reminder only — every manual stays searchable everywhere)</legend>
            ${(() => {
              const pinned = this.#activeWorkspace()?.associated_manuals?.[0] ?? [];
              return pinned.length
                ? html`
                    <p class="pinned-chips">
                      ${pinned.map(
                        (manualName) => html`
                          <span class="chip">
                            ${manualName}
                            <button
                              type="button"
                              aria-label="Unpin ${manualName}"
                              @click=${() => this.#toggleAssociatedManual(manualName, false)}
                            >
                              ×
                            </button>
                          </span>
                        `,
                      )}
                    </p>
                  `
                : html`<p class="status">No manuals pinned yet.</p>`;
            })()}
            <label style="display: block; margin-top: 8px;">
              Category/type
              <select @change=${this.#handleManualCategoryFilter}>
                <option value="" ?selected=${this.manualCategoryFilter === ''}>All categories (global search by name)</option>
                ${[...new Set(this.manualCategories.values())]
                  .sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))
                  .map(
                    (category) => html`<option value=${category} ?selected=${category === this.manualCategoryFilter}>${category}</option>`,
                  )}
              </select>
            </label>
            <input
              type="text"
              style="display: block; margin-top: 8px;"
              placeholder="Filter manuals by name (e.g. rust, sql, mmucc)..."
              .value=${this.manualFilterText}
              @input=${this.#handleManualFilterInput}
            />
            <div style="margin-top: 8px;">
              ${this.manualOptions
                .filter(
                  (manualName) =>
                    !this.manualCategoryFilter ||
                    this.manualCategories.get(manualName) === this.manualCategoryFilter,
                )
                .filter((manualName) =>
                  manualName.toLowerCase().includes(this.manualFilterText.trim().toLowerCase()),
                )
                .map(
                  (manualName) => html`
                  <label style="display: block;">
                    <input
                      type="checkbox"
                      .checked=${(this.#activeWorkspace()?.associated_manuals?.[0] ?? []).includes(manualName)}
                      @change=${(e) => this.#toggleAssociatedManual(manualName, e.target.checked)}
                    />
                    ${manualName}
                    ${this.manualCategories.has(manualName)
                      ? html`<span class="manual-category-tag">[${this.manualCategories.get(manualName)}]</span>`
                      : ''}
                  </label>
                `,
                )}
            </div>
          </fieldset>
        </details>
        </aside>
        </div>

        <footer class="statusbar">
          <span>👤 ${this.profileName || 'Commander'} <button @click=${this.#logout}>Log Out</button></span>
          <span>
            Status: ${this.statusMessage || 'Idle'} | Mode: ${this.operationalMode}${this.lastBrain
              ? ` | Brain: ${this.lastBrain}`
              : ''}
          </span>
          <span>Skippy v5.8</span>
        </footer>
      </div>
    `;
    render(body, document.getElementById('root'));
    this.#scrollTranscriptToBottom();
  }

  // Chat feed is chronological (oldest top, newest bottom), so keep the
  // viewport pinned to the latest message after every render — same as any
  // standard messaging app. requestAnimationFrame lets lit-html finish
  // patching the DOM first so scrollHeight reflects the new content.
  #scrollTranscriptToBottom() {
    requestAnimationFrame(() => {
      const el = document.getElementById('transcript-scroll');
      if (el) el.scrollTop = el.scrollHeight;
    });
  }
}

export default App;
