import { MemorySaver } from "@langchain/langgraph";
import pg from "pg";

// MemorySaver keeps LangGraph checkpoint state in-memory (per process).
// This eliminates the ~12s overhead from 5+ Postgres round-trips per request
// (PostgresSaver was writing to Supabase after every node execution).
// Trade-off: state is lost on server restart, but the app already has
// auto-recovery for corrupt sessions and messages are persisted in agent_messages.
let _saver: MemorySaver | null = null;

export async function getCheckpointer(): Promise<MemorySaver> {
  if (!_saver) {
    _saver = new MemorySaver();
    console.log("[checkpointer] using MemorySaver (in-memory, ~0ms per checkpoint)");
  }
  return _saver;
}

/**
 * Clears all LangGraph checkpoint state for a given session.
 * With MemorySaver, deletes from its internal storage Map.
 * Also cleans up Postgres tables if they exist (legacy cleanup).
 */
export async function clearCheckpoint(sessionId: string): Promise<void> {
  // Clear in-memory state
  if (_saver) {
    const storage = (_saver as unknown as { storage?: Map<string, unknown> }).storage;
    if (storage instanceof Map) {
      storage.delete(sessionId);
    }
  }

  // Legacy: also clear from Postgres tables if DATABASE_URL is set
  const url = process.env.DATABASE_URL;
  if (!url) return;
  const client = new pg.Client({ connectionString: url });
  try {
    await client.connect();
    await client.query("DELETE FROM checkpoint_writes WHERE thread_id = $1", [sessionId]);
    await client.query("DELETE FROM checkpoint_blobs WHERE thread_id = $1", [sessionId]);
    await client.query("DELETE FROM checkpoints WHERE thread_id = $1", [sessionId]);
  } catch {
    // Tables may not exist; ignore
  } finally {
    await client.end();
  }
}
