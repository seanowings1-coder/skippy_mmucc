export const idlFactory = ({ IDL }) => {
  const NewChunk = IDL.Record({
    'title' : IDL.Text,
    'content' : IDL.Text,
    'section' : IDL.Text,
    'embedding' : IDL.Vec(IDL.Float32),
  });
  const GeneratedArtifact = IDL.Record({
    'id' : IDL.Nat64,
    'title' : IDL.Opt(IDL.Text),
    'owner' : IDL.Principal,
    'data' : IDL.Vec(IDL.Nat8),
    'kind' : IDL.Text,
    'mime' : IDL.Opt(IDL.Text),
    'created_at' : IDL.Nat64,
    'total_size' : IDL.Opt(IDL.Nat64),
    'chunk_count' : IDL.Opt(IDL.Nat32),
    'notes' : IDL.Opt(IDL.Text),
  });
  const Message = IDL.Record({
    'content' : IDL.Text,
    'role' : IDL.Text,
    'compressed' : IDL.Opt(IDL.Bool),
    'timestamp' : IDL.Nat64,
    'embedding' : IDL.Opt(IDL.Vec(IDL.Float32)),
  });
  const LongTermLogEntry = IDL.Record({
    'id' : IDL.Nat64,
    'content' : IDL.Text,
    'workspace_id' : IDL.Nat64,
    'owner' : IDL.Principal,
    'role' : IDL.Text,
    'timestamp' : IDL.Nat64,
    'embedding' : IDL.Opt(IDL.Vec(IDL.Float32)),
  });
  const DocumentSection = IDL.Record({
    'id' : IDL.Nat64,
    'title' : IDL.Text,
    'content' : IDL.Text,
    'section' : IDL.Text,
    'manual_name' : IDL.Text,
    'category' : IDL.Opt(IDL.Text),
    'embedding' : IDL.Opt(IDL.Vec(IDL.Float32)),
  });
  const EvolutionProfile = IDL.Record({
    'proactive_interruption' : IDL.Float32,
    'technical_precision' : IDL.Float32,
    'snark_level' : IDL.Float32,
    'vendor_skepticism' : IDL.Float32,
  });
  const PersonaProfile = IDL.Record({
    'name' : IDL.Opt(IDL.Text),
    'voice_id' : IDL.Opt(IDL.Text),
  });
  const EmergencyEvent = IDL.Record({
    'id' : IDL.Nat64,
    'is_test' : IDL.Opt(IDL.Bool),
    'secure_token' : IDL.Text,
    'owner' : IDL.Principal,
    'started_at' : IDL.Nat64,
  });
  const EmergencyAudioChunk = IDL.Record({
    'id' : IDL.Nat64,
    'data' : IDL.Vec(IDL.Nat8),
    'emergency_id' : IDL.Nat64,
    'created_at' : IDL.Nat64,
  });
  const ArtifactMeta = IDL.Record({
    'id' : IDL.Nat64,
    'title' : IDL.Opt(IDL.Text),
    'kind' : IDL.Text,
    'mime' : IDL.Opt(IDL.Text),
    'created_at' : IDL.Nat64,
    'total_size' : IDL.Opt(IDL.Nat64),
    'chunk_count' : IDL.Opt(IDL.Nat32),
    'notes' : IDL.Opt(IDL.Text),
  });
  const Contact = IDL.Record({
    'id' : IDL.Nat64,
    'shared' : IDL.Bool,
    'relationship' : IDL.Opt(IDL.Text),
    'owner' : IDL.Principal,
    'name' : IDL.Text,
    'created_at' : IDL.Nat64,
    'email' : IDL.Text,
    'keywords' : IDL.Opt(IDL.Vec(IDL.Text)),
    'company' : IDL.Opt(IDL.Text),
  });
  const EvolutionLogEntry = IDL.Record({
    'id' : IDL.Nat64,
    'owner' : IDL.Principal,
    'summary' : IDL.Text,
    'timestamp' : IDL.Nat64,
  });
  const KnownFact = IDL.Record({
    'id' : IDL.Nat64,
    'owner' : IDL.Principal,
    'fact' : IDL.Text,
    'created_at' : IDL.Nat64,
    'category' : IDL.Opt(IDL.Text),
    'follow_up_at' : IDL.Opt(IDL.Nat64),
  });
  const RosterProfile = IDL.Record({
    'id' : IDL.Nat64,
    'owner' : IDL.Principal,
    'name' : IDL.Text,
    'role' : IDL.Opt(IDL.Text),
    'created_at' : IDL.Nat64,
    'trigger_phrase' : IDL.Text,
    'notes' : IDL.Opt(IDL.Text),
  });
  const WorkspaceStatus = IDL.Variant({
    'Active' : IDL.Null,
    'Archived' : IDL.Null,
  });
  const Workspace = IDL.Record({
    'id' : IDL.Nat64,
    'status' : WorkspaceStatus,
    'owner' : IDL.Principal,
    'name' : IDL.Text,
    'created_at' : IDL.Nat64,
    'critic_loop_resolved' : IDL.Opt(IDL.Bool),
    'associated_manuals' : IDL.Opt(IDL.Vec(IDL.Text)),
    'scratchpad' : IDL.Opt(IDL.Text),
  });
  const RecalledExchange = IDL.Record({
    'id' : IDL.Nat64,
    'user_text' : IDL.Text,
    'score' : IDL.Float32,
    'timestamp' : IDL.Nat64,
    'reply' : IDL.Text,
  });
  const CourierMessage = IDL.Record({
    'id' : IDL.Nat64,
    'content' : IDL.Text,
    'recipient' : IDL.Principal,
    'created_at' : IDL.Nat64,
    'sender' : IDL.Principal,
  });
  const EvolutionDeltas = IDL.Record({
    'vendor_skepticism_delta' : IDL.Float32,
    'snark_level_delta' : IDL.Float32,
    'proactive_interruption_delta' : IDL.Float32,
    'technical_precision_delta' : IDL.Float32,
  });
  const ScoredSection = IDL.Record({
    'section' : DocumentSection,
    'score' : IDL.Float32,
  });
  const SessionInfo = IDL.Record({
    'principal' : IDL.Principal,
    'name' : IDL.Opt(IDL.Text),
    'voice_id' : IDL.Opt(IDL.Text),
  });
  return IDL.Service({
    'add_contact' : IDL.Func(
        [
          IDL.Text,
          IDL.Text,
          IDL.Opt(IDL.Text),
          IDL.Opt(IDL.Text),
          IDL.Opt(IDL.Vec(IDL.Text)),
          IDL.Bool,
        ],
        [IDL.Nat64],
        [],
      ),
    'add_known_fact' : IDL.Func(
        [IDL.Text, IDL.Opt(IDL.Text), IDL.Opt(IDL.Nat64)],
        [IDL.Nat64],
        [],
      ),
    'add_manual_chunks' : IDL.Func(
        [IDL.Text, IDL.Opt(IDL.Text), IDL.Vec(NewChunk)],
        [IDL.Vec(IDL.Nat64)],
        [],
      ),
    'add_manual_section' : IDL.Func(
        [IDL.Text, IDL.Text, IDL.Text, IDL.Text],
        [IDL.Nat64],
        [],
      ),
    'add_roster_profile' : IDL.Func(
        [IDL.Text, IDL.Text, IDL.Opt(IDL.Text), IDL.Opt(IDL.Text)],
        [IDL.Nat64],
        [],
      ),
    'append_artifact_chunk' : IDL.Func([IDL.Nat64, IDL.Vec(IDL.Nat8)], [], []),
    'append_emergency_audio_chunk' : IDL.Func(
        [IDL.Nat64, IDL.Vec(IDL.Nat8)],
        [IDL.Nat64],
        [],
      ),
    'append_turn' : IDL.Func([IDL.Nat64, IDL.Text, IDL.Text], [IDL.Nat64], []),
    'archive_workspace' : IDL.Func([IDL.Nat64], [], []),
    'courier_messages_pending' : IDL.Func(
        [IDL.Vec(IDL.Nat64)],
        [IDL.Vec(IDL.Nat64)],
        ['query'],
      ),
    'create_workspace' : IDL.Func([IDL.Text], [IDL.Nat64], []),
    'delete_artifact' : IDL.Func([IDL.Nat64], [], []),
    'delete_contact' : IDL.Func([IDL.Nat64], [], []),
    'delete_emergency' : IDL.Func([IDL.Nat64], [], []),
    'delete_known_fact' : IDL.Func([IDL.Nat64], [], []),
    'delete_manual' : IDL.Func([IDL.Text], [IDL.Nat64], []),
    'delete_manual_section' : IDL.Func([IDL.Nat64], [IDL.Bool], []),
    'delete_roster_profile' : IDL.Func([IDL.Nat64], [], []),
    'delete_workspace' : IDL.Func([IDL.Nat64], [], []),
    'forget_deleted_workspaces' : IDL.Func([], [IDL.Nat32], []),
    'get_artifact' : IDL.Func(
        [IDL.Nat64],
        [IDL.Opt(GeneratedArtifact)],
        ['query'],
      ),
    'get_artifact_chunk' : IDL.Func(
        [IDL.Nat64, IDL.Nat32],
        [IDL.Opt(IDL.Vec(IDL.Nat8))],
        ['query'],
      ),
    'get_cycle_balance' : IDL.Func([], [IDL.Nat64], ['query']),
    'get_history' : IDL.Func([IDL.Nat64], [IDL.Vec(Message)], ['query']),
    'get_long_term_log' : IDL.Func(
        [IDL.Nat64],
        [IDL.Vec(LongTermLogEntry)],
        ['query'],
      ),
    'get_manual_section' : IDL.Func(
        [IDL.Nat64],
        [IDL.Opt(DocumentSection)],
        ['query'],
      ),
    'get_my_evolution_profile' : IDL.Func([], [EvolutionProfile], ['query']),
    'get_my_persona_profile' : IDL.Func(
        [],
        [IDL.Opt(PersonaProfile)],
        ['query'],
      ),
    'get_pump_config' : IDL.Func(
        [],
        [IDL.Principal, IDL.Nat, IDL.Nat, IDL.Nat],
        ['query'],
      ),
    'get_spendable_cycles' : IDL.Func([], [IDL.Nat64], ['query']),
    'greet' : IDL.Func([IDL.Text], [IDL.Text], ['query']),
    'index_memories' : IDL.Func(
        [IDL.Vec(IDL.Tuple(IDL.Nat64, IDL.Vec(IDL.Float32)))],
        [IDL.Nat32],
        [],
      ),
    'list_all_emergencies' : IDL.Func([], [IDL.Vec(EmergencyEvent)], ['query']),
    'list_emergency_audio_chunks' : IDL.Func(
        [IDL.Nat64],
        [IDL.Vec(EmergencyAudioChunk)],
        ['query'],
      ),
    'list_manual_names' : IDL.Func([], [IDL.Vec(IDL.Text)], ['query']),
    'list_my_artifacts' : IDL.Func([], [IDL.Vec(ArtifactMeta)], ['query']),
    'list_my_contacts' : IDL.Func([], [IDL.Vec(Contact)], ['query']),
    'list_my_evolution_log' : IDL.Func(
        [IDL.Nat32],
        [IDL.Vec(EvolutionLogEntry)],
        ['query'],
      ),
    'list_my_known_facts' : IDL.Func([], [IDL.Vec(KnownFact)], ['query']),
    'list_my_roster_profiles' : IDL.Func(
        [],
        [IDL.Vec(RosterProfile)],
        ['query'],
      ),
    'list_my_workspaces' : IDL.Func([], [IDL.Vec(Workspace)], ['query']),
    'list_sections_by_manual' : IDL.Func(
        [IDL.Text],
        [IDL.Vec(DocumentSection)],
        ['query'],
      ),
    'list_unindexed_memories' : IDL.Func(
        [IDL.Nat32],
        [IDL.Vec(RecalledExchange)],
        ['query'],
      ),
    'login' : IDL.Func(
        [],
        [IDL.Variant({ 'Ok' : IDL.Text, 'Err' : IDL.Text })],
        [],
      ),
    'manual_category_map' : IDL.Func(
        [],
        [IDL.Vec(IDL.Tuple(IDL.Text, IDL.Text))],
        ['query'],
      ),
    'mark_critic_loop_resolved' : IDL.Func([IDL.Nat64], [], []),
    'mark_emergency_test' : IDL.Func([IDL.Nat64, IDL.Bool], [], []),
    'overwrite_turn_content' : IDL.Func(
        [IDL.Nat64, IDL.Nat64, IDL.Text],
        [],
        [],
      ),
    'pop_pending_courier_messages' : IDL.Func(
        [],
        [IDL.Vec(CourierMessage)],
        [],
      ),
    'purge_history' : IDL.Func([IDL.Nat64], [], []),
    'queue_courier_message' : IDL.Func([IDL.Text], [IDL.Nat64], []),
    'record_evolution_event' : IDL.Func(
        [EvolutionDeltas, IDL.Text],
        [IDL.Nat64],
        [],
      ),
    'restore_workspace' : IDL.Func([IDL.Nat64], [], []),
    'search_manuals_by_keyword' : IDL.Func(
        [IDL.Vec(IDL.Text)],
        [IDL.Vec(DocumentSection)],
        ['query'],
      ),
    'search_memories' : IDL.Func(
        [IDL.Vec(IDL.Float32), IDL.Nat32, IDL.Float32, IDL.Opt(IDL.Nat64)],
        [IDL.Vec(RecalledExchange)],
        ['query'],
      ),
    'search_similar_chunks' : IDL.Func(
        [IDL.Vec(IDL.Float32), IDL.Nat32],
        [IDL.Vec(ScoredSection)],
        ['query'],
      ),
    'set_persona_profile' : IDL.Func([IDL.Text, IDL.Text], [], []),
    'start_artifact' : IDL.Func(
        [IDL.Text, IDL.Opt(IDL.Text), IDL.Opt(IDL.Text), IDL.Opt(IDL.Text)],
        [IDL.Nat64],
        [],
      ),
    'start_emergency' : IDL.Func([IDL.Text], [IDL.Nat64], []),
    'trigger_fuel_pump' : IDL.Func([], [IDL.Text], []),
    'update_associated_manuals' : IDL.Func(
        [IDL.Nat64, IDL.Vec(IDL.Text)],
        [],
        [],
      ),
    'update_contact' : IDL.Func(
        [
          IDL.Nat64,
          IDL.Text,
          IDL.Text,
          IDL.Opt(IDL.Text),
          IDL.Opt(IDL.Text),
          IDL.Opt(IDL.Vec(IDL.Text)),
          IDL.Bool,
        ],
        [],
        [],
      ),
    'update_known_fact' : IDL.Func(
        [IDL.Nat64, IDL.Text, IDL.Opt(IDL.Text), IDL.Opt(IDL.Nat64)],
        [],
        [],
      ),
    'update_roster_profile' : IDL.Func(
        [IDL.Nat64, IDL.Text, IDL.Text, IDL.Opt(IDL.Text), IDL.Opt(IDL.Text)],
        [],
        [],
      ),
    'update_scratchpad' : IDL.Func([IDL.Nat64, IDL.Text], [], []),
    'validate_session' : IDL.Func(
        [IDL.Text],
        [IDL.Opt(SessionInfo)],
        ['query'],
      ),
    'verify_unlock' : IDL.Func([], [IDL.Bool], ['query']),
  });
};
export const init = ({ IDL }) => {
  return [IDL.Principal, IDL.Principal, IDL.Principal];
};
