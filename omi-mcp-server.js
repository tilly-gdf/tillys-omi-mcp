#!/usr/bin/env node

/**
 * Omi MCP Server v3.0 (Local stdio)
 *
 * Full MCP server for Claude Desktop connecting to both Omi's Developer
 * REST API and Omi's Internal API (Firebase Auth).
 *
 * v3.0 Changes:
 * - Conversation lifecycle visibility: query by status (in_progress, processing, failed, etc.)
 * - Process/reprocess stuck conversations
 * - App/template management (list enabled, enable, disable, delete, get details)
 * - People/speaker profile management (list, create, rename, delete)
 * - Conversation search (full-text across all conversations)
 * - Conversation merge (combine fragmented recordings)
 *
 * v2.1 Changes:
 * - Transcript segment editing (edit_segment_text, assign_segments) via internal API
 * - Firebase Auth token management for internal API endpoints
 * - Dual auth: dev API key for standard tools, Firebase for internal tools
 *
 * v2.0 Changes:
 * - Full CRUD for memories, conversations, action items, goals
 * - Conversation creation from both text and transcript segments
 *
 * Auth Layers:
 *   Developer API (/v1/dev/...) - Bearer API key - memories, action items, goals, basic conversation CRUD
 *   Internal API (/v1/...) - Firebase ID token - conversation lifecycle, apps, people, search, merge, segments
 *
 * API Reference: https://docs.omi.me/doc/developer/api/overview
 * Dev API source: github.com/BasedHardware/omi/blob/main/backend/routers/developer.py
 * Internal API source: github.com/BasedHardware/omi/blob/main/backend/routers/conversations.py
 * Apps API source: github.com/BasedHardware/omi/blob/main/backend/routers/apps.py
 * Users API source: github.com/BasedHardware/omi/blob/main/backend/routers/users.py
 */

const BASE_URL = process.env.OMI_API_BASE_URL || "https://api.omi.me";
const API_KEY = process.env.OMI_DEV_API_KEY || "";

// ─── Firebase Auth (for internal API endpoints) ────────────────────
const FIREBASE_API_KEY = process.env.OMI_FIREBASE_API_KEY || "";
const FIREBASE_REFRESH_TOKEN = process.env.OMI_FIREBASE_REFRESH_TOKEN || "";

// Cached Firebase ID token (refreshed automatically)
let firebaseIdToken = null;
let firebaseTokenExpiry = 0;

async function getFirebaseIdToken() {
  // Return cached token if still valid (with 5-min buffer)
  if (firebaseIdToken && Date.now() < firebaseTokenExpiry - 300000) {
    return firebaseIdToken;
  }

  if (!FIREBASE_REFRESH_TOKEN) {
    throw new Error(
      "OMI_FIREBASE_REFRESH_TOKEN not set. Internal API tools require Firebase Auth. " +
      "See transcript-editing setup docs for how to get your refresh token."
    );
  }

  const response = await fetch(
    `https://securetoken.googleapis.com/v1/token?key=${FIREBASE_API_KEY}`,
    {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body: `grant_type=refresh_token&refresh_token=${FIREBASE_REFRESH_TOKEN}`
    }
  );

  if (!response.ok) {
    const errorText = await response.text().catch(() => "Unknown error");
    throw new Error(`Firebase token refresh failed (${response.status}): ${errorText}`);
  }

  const data = await response.json();
  firebaseIdToken = data.id_token;
  // expires_in is in seconds, convert to ms
  firebaseTokenExpiry = Date.now() + (parseInt(data.expires_in, 10) * 1000);

  process.stderr.write(`[omi-mcp] Firebase ID token refreshed, expires in ${data.expires_in}s\n`);
  return firebaseIdToken;
}

// ─── MCP Protocol Constants ────────────────────────────────────────
const JSONRPC_VERSION = "2.0";
const MCP_PROTOCOL_VERSION = "2025-11-25";

const SERVER_INFO = {
  name: "omi-local",
  version: "3.0.0"
};

const SERVER_CAPABILITIES = {
  tools: {}
};

// ─── Tool Definitions ──────────────────────────────────────────────

const TOOLS = [

  // ══════════════════════════════════════════════════════════════════
  // DEVELOPER API TOOLS (Bearer API Key auth)
  // ══════════════════════════════════════════════════════════════════

  // ── Memories ───────────────────────────────────────────────────

  {
    name: "get_memories",
    description: "Retrieve memories from Omi. Returns extracted facts and insights from conversations. Memories have fields: id, content, category, visibility, tags, created_at, updated_at, reviewed, edited.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Max memories to return (default: 25, max: 100)"
        },
        offset: {
          type: "number",
          description: "Number to skip for pagination (default: 0)"
        },
        categories: {
          type: "string",
          description: "Comma-separated category filter (e.g., 'interesting,system,manual')"
        }
      }
    }
  },
  {
    name: "create_memory",
    description: "Create a single memory in Omi. Stores a fact, insight, or piece of information.",
    inputSchema: {
      type: "object",
      properties: {
        content: {
          type: "string",
          description: "The memory content (1-500 characters)"
        },
        category: {
          type: "string",
          description: "Category: 'interesting', 'system', or 'manual' (auto-categorized if omitted)"
        },
        visibility: {
          type: "string",
          description: "'public' or 'private' (default: 'private')"
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Tags to associate with the memory"
        }
      },
      required: ["content"]
    }
  },
  {
    name: "create_memories_batch",
    description: "Create multiple memories at once (max 25 per batch).",
    inputSchema: {
      type: "object",
      properties: {
        memories: {
          type: "array",
          description: "Array of memory objects, each with 'content' (required), optional 'category', 'visibility', 'tags'",
          items: {
            type: "object",
            properties: {
              content: { type: "string" },
              category: { type: "string" },
              visibility: { type: "string" },
              tags: { type: "array", items: { type: "string" } }
            },
            required: ["content"]
          }
        }
      },
      required: ["memories"]
    }
  },
  {
    name: "update_memory",
    description: "Update a memory's content, visibility, tags, or category. Use this to fix incorrect memories (e.g., wrong names, bad transcription artifacts).",
    inputSchema: {
      type: "object",
      properties: {
        memory_id: {
          type: "string",
          description: "The ID of the memory to update"
        },
        content: {
          type: "string",
          description: "New content for the memory (1-500 chars)"
        },
        visibility: {
          type: "string",
          description: "New visibility: 'public' or 'private'"
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "New tags for the memory"
        },
        category: {
          type: "string",
          description: "New category: 'interesting', 'system', or 'manual'"
        }
      },
      required: ["memory_id"]
    }
  },
  {
    name: "delete_memory",
    description: "Permanently delete a memory by ID.",
    inputSchema: {
      type: "object",
      properties: {
        memory_id: {
          type: "string",
          description: "The ID of the memory to delete"
        }
      },
      required: ["memory_id"]
    }
  },

  // ── Conversations (Developer API - completed only) ─────────────

  {
    name: "get_conversations",
    description: "Retrieve completed conversations from Omi via the Developer API. Only returns fully processed (status: completed) conversations. For conversations in other states (in_progress, processing, failed), use get_conversations_by_status instead.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Max conversations to return (default: 25)"
        },
        offset: {
          type: "number",
          description: "Number to skip for pagination (default: 0)"
        },
        include_transcript: {
          type: "boolean",
          description: "Include full transcript segments (default: false)"
        },
        start_date: {
          type: "string",
          description: "Filter: conversations after this ISO datetime"
        },
        end_date: {
          type: "string",
          description: "Filter: conversations before this ISO datetime"
        },
        categories: {
          type: "string",
          description: "Comma-separated category filter"
        }
      }
    }
  },
  {
    name: "get_conversation",
    description: "Get a single conversation by ID, with optional full transcript.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The conversation ID"
        },
        include_transcript: {
          type: "boolean",
          description: "Include full transcript segments (default: false)"
        }
      },
      required: ["conversation_id"]
    }
  },
  {
    name: "create_conversation",
    description: "Create a new conversation from text. Processes through the full pipeline: generates title/overview/category, extracts action items and memories.",
    inputSchema: {
      type: "object",
      properties: {
        text: {
          type: "string",
          description: "The conversation text/transcript (1-100,000 chars)"
        },
        text_source: {
          type: "string",
          description: "Source type: 'audio_transcript', 'message', or 'other' (default: 'other')"
        },
        text_source_spec: {
          type: "string",
          description: "Additional source info (e.g., 'email', 'slack', 'whatsapp')"
        },
        started_at: {
          type: "string",
          description: "ISO datetime when conversation started (defaults to now)"
        },
        finished_at: {
          type: "string",
          description: "ISO datetime when conversation ended"
        },
        language: {
          type: "string",
          description: "ISO 639-1 language code (default: 'en')"
        }
      },
      required: ["text"]
    }
  },
  {
    name: "create_conversation_from_segments",
    description: "Create a conversation from structured transcript segments with speaker and timing info. For advanced integrations with diarization data.",
    inputSchema: {
      type: "object",
      properties: {
        transcript_segments: {
          type: "array",
          description: "Array of segments, each with: text (required), speaker (e.g., 'SPEAKER_00'), speaker_id, is_user (bool), person_id, start (seconds), end (seconds)",
          items: {
            type: "object",
            properties: {
              text: { type: "string" },
              speaker: { type: "string" },
              speaker_id: { type: "number" },
              is_user: { type: "boolean" },
              person_id: { type: "string" },
              start: { type: "number" },
              end: { type: "number" }
            },
            required: ["text", "start", "end"]
          }
        },
        source: {
          type: "string",
          description: "Source: 'omi', 'phone', 'desktop', 'external_integration', etc."
        },
        started_at: { type: "string", description: "ISO datetime" },
        finished_at: { type: "string", description: "ISO datetime" },
        language: { type: "string", description: "ISO 639-1 code (default: 'en')" }
      },
      required: ["transcript_segments"]
    }
  },
  {
    name: "update_conversation",
    description: "Update a conversation's title or discard status.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The conversation ID to update"
        },
        title: {
          type: "string",
          description: "New title (1-500 chars)"
        },
        discarded: {
          type: "boolean",
          description: "Set discard status (true = discarded)"
        }
      },
      required: ["conversation_id"]
    }
  },
  {
    name: "delete_conversation",
    description: "Permanently delete a conversation by ID.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The conversation ID to delete"
        }
      },
      required: ["conversation_id"]
    }
  },

  // ── Action Items ───────────────────────────────────────────────

  {
    name: "get_action_items",
    description: "Retrieve action items (tasks/to-dos) from Omi conversations.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Max items to return (default: 100)"
        },
        offset: {
          type: "number",
          description: "Number to skip for pagination"
        },
        completed: {
          type: "boolean",
          description: "Filter by completion status"
        },
        conversation_id: {
          type: "string",
          description: "Filter by conversation ID"
        },
        start_date: {
          type: "string",
          description: "Filter: items after this ISO datetime"
        },
        end_date: {
          type: "string",
          description: "Filter: items before this ISO datetime"
        }
      }
    }
  },
  {
    name: "create_action_item",
    description: "Create a standalone action item (not tied to a conversation).",
    inputSchema: {
      type: "object",
      properties: {
        description: {
          type: "string",
          description: "The action item description (1-500 chars)"
        },
        completed: {
          type: "boolean",
          description: "Completion status (default: false)"
        },
        due_at: {
          type: "string",
          description: "Due date in ISO 8601 format with timezone"
        }
      },
      required: ["description"]
    }
  },
  {
    name: "create_action_items_batch",
    description: "Create multiple action items at once (max 50 per batch).",
    inputSchema: {
      type: "object",
      properties: {
        action_items: {
          type: "array",
          description: "Array of action item objects, each with 'description' (required), optional 'completed', 'due_at'",
          items: {
            type: "object",
            properties: {
              description: { type: "string" },
              completed: { type: "boolean" },
              due_at: { type: "string" }
            },
            required: ["description"]
          }
        }
      },
      required: ["action_items"]
    }
  },
  {
    name: "update_action_item",
    description: "Update an action item's description, completion status, or due date.",
    inputSchema: {
      type: "object",
      properties: {
        action_item_id: {
          type: "string",
          description: "The action item ID to update"
        },
        description: {
          type: "string",
          description: "New description (1-500 chars)"
        },
        completed: {
          type: "boolean",
          description: "New completion status"
        },
        due_at: {
          type: "string",
          description: "New due date (ISO 8601, set null to remove)"
        }
      },
      required: ["action_item_id"]
    }
  },
  {
    name: "delete_action_item",
    description: "Permanently delete an action item by ID.",
    inputSchema: {
      type: "object",
      properties: {
        action_item_id: {
          type: "string",
          description: "The action item ID to delete"
        }
      },
      required: ["action_item_id"]
    }
  },

  // ── Goals ──────────────────────────────────────────────────────

  {
    name: "get_goals",
    description: "Retrieve user goals from Omi. Goals have types: boolean, scale, or numeric.",
    inputSchema: {
      type: "object",
      properties: {
        limit: {
          type: "number",
          description: "Max goals to return (default: 10)"
        },
        include_inactive: {
          type: "boolean",
          description: "Include inactive/completed goals (default: false)"
        }
      }
    }
  },
  {
    name: "create_goal",
    description: "Create a new goal. Max 3 active goals - oldest is deactivated if at limit.",
    inputSchema: {
      type: "object",
      properties: {
        title: {
          type: "string",
          description: "Goal title (1-500 chars)"
        },
        goal_type: {
          type: "string",
          description: "Type: 'boolean', 'scale', or 'numeric' (default: 'scale')"
        },
        target_value: {
          type: "number",
          description: "Target value to achieve"
        },
        current_value: {
          type: "number",
          description: "Current progress (default: 0)"
        },
        min_value: {
          type: "number",
          description: "Minimum scale value (default: 0)"
        },
        max_value: {
          type: "number",
          description: "Maximum scale value (default: 10)"
        },
        unit: {
          type: "string",
          description: "Unit label (e.g., 'users', 'points')"
        }
      },
      required: ["title", "target_value"]
    }
  },
  {
    name: "update_goal",
    description: "Update a goal's title, values, or unit.",
    inputSchema: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "The goal ID to update"
        },
        title: { type: "string" },
        target_value: { type: "number" },
        current_value: { type: "number" },
        min_value: { type: "number" },
        max_value: { type: "number" },
        unit: { type: "string" }
      },
      required: ["goal_id"]
    }
  },
  {
    name: "update_goal_progress",
    description: "Quick update of just the progress value for a goal.",
    inputSchema: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "The goal ID"
        },
        current_value: {
          type: "number",
          description: "New progress value"
        }
      },
      required: ["goal_id", "current_value"]
    }
  },
  {
    name: "get_goal_history",
    description: "Get progress history for a goal over time.",
    inputSchema: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "The goal ID"
        },
        days: {
          type: "number",
          description: "Number of days of history (max 365, default: 30)"
        }
      },
      required: ["goal_id"]
    }
  },
  {
    name: "delete_goal",
    description: "Delete a goal by ID.",
    inputSchema: {
      type: "object",
      properties: {
        goal_id: {
          type: "string",
          description: "The goal ID to delete"
        }
      },
      required: ["goal_id"]
    }
  },

  // ══════════════════════════════════════════════════════════════════
  // INTERNAL API TOOLS (Firebase Auth)
  // ══════════════════════════════════════════════════════════════════

  // ── Conversation Lifecycle ─────────────────────────────────────

  {
    name: "get_conversations_by_status",
    description: "List conversations filtered by status via Internal API. Unlike get_conversations (dev API, completed only), this can see ALL conversation states: in_progress (device recording/buffering), processing (generating summary), merging, completed, failed. Essential for finding stuck or lost conversations. Default returns all statuses.",
    inputSchema: {
      type: "object",
      properties: {
        statuses: {
          type: "string",
          description: "Comma-separated statuses to include: 'in_progress', 'processing', 'merging', 'completed', 'failed'. Default: 'in_progress,processing,completed,failed'"
        },
        limit: {
          type: "number",
          description: "Max conversations to return (default: 100)"
        },
        offset: {
          type: "number",
          description: "Number to skip for pagination (default: 0)"
        },
        include_discarded: {
          type: "boolean",
          description: "Include discarded conversations (default: true)"
        },
        start_date: {
          type: "string",
          description: "Filter: conversations after this ISO datetime"
        },
        end_date: {
          type: "string",
          description: "Filter: conversations before this ISO datetime"
        }
      }
    }
  },
  {
    name: "process_in_progress_conversation",
    description: "Trigger processing of a stuck in_progress conversation. Moves it from in_progress -> processing -> completed. Use when a conversation was recorded but never finished processing (e.g., Bluetooth disconnect, app crash). Returns the processed conversation with generated title, summary, action items, and memories.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "reprocess_conversation",
    description: "Force reprocess any conversation. Regenerates title, overview, category, action items, and memories from the transcript. Useful for fixing bad AI summaries, re-running after transcript edits, or processing with a different language code. Can optionally trigger only a specific app.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The conversation ID to reprocess"
        },
        language_code: {
          type: "string",
          description: "ISO 639-1 language code to use for reprocessing (optional, defaults to conversation's original language)"
        },
        app_id: {
          type: "string",
          description: "Optional app ID - if provided, only this app will be triggered during reprocessing"
        }
      },
      required: ["conversation_id"]
    }
  },

  // ── Conversation Search & Merge ────────────────────────────────

  {
    name: "search_conversations",
    description: "Full-text search across all conversations. Searches titles, overviews, and transcript content. Returns paginated results.",
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          description: "Search query text"
        },
        page: {
          type: "number",
          description: "Page number (default: 1)"
        },
        per_page: {
          type: "number",
          description: "Results per page (default: 10)"
        },
        include_discarded: {
          type: "boolean",
          description: "Include discarded conversations (default: true)"
        },
        start_date: {
          type: "string",
          description: "Filter: conversations after this ISO datetime"
        },
        end_date: {
          type: "string",
          description: "Filter: conversations before this ISO datetime"
        }
      },
      required: ["query"]
    }
  },
  {
    name: "merge_conversations",
    description: "Merge multiple conversations into one new conversation. Useful for fragmented recordings that should be a single session. Runs asynchronously - returns immediately with status 'merging'. Source conversations are deleted after merge. Requires minimum 2 conversation IDs.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_ids: {
          type: "array",
          items: { type: "string" },
          description: "IDs of conversations to merge (minimum 2)"
        },
        reprocess: {
          type: "boolean",
          description: "Whether to regenerate summary from merged transcript (default: true)"
        }
      },
      required: ["conversation_ids"]
    }
  },

  // ── Transcript Segment Editing ─────────────────────────────────

  {
    name: "edit_segment_text",
    description: "Edit a single transcript segment's text in place. Use this to fix transcription errors, garbled audio, or wrong words. Requires a segment_id from get_conversation(include_transcript=true). Uses Omi's internal API with Firebase Auth.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The conversation ID containing the segment"
        },
        segment_id: {
          type: "string",
          description: "The UUID of the specific transcript segment to edit (from transcript_segments[].id)"
        },
        text: {
          type: "string",
          description: "The corrected text for this segment"
        }
      },
      required: ["conversation_id", "segment_id", "text"]
    }
  },
  {
    name: "assign_segments",
    description: "Bulk assign speaker identity to transcript segments. Can set is_user (mark as the Omi wearer) or person_id (link to a known person). Use to fix speaker misattribution. When assigning person_id, it triggers background speaker sample extraction for improved future diarization.",
    inputSchema: {
      type: "object",
      properties: {
        conversation_id: {
          type: "string",
          description: "The conversation ID containing the segments"
        },
        segment_ids: {
          type: "array",
          items: { type: "string" },
          description: "Array of segment UUIDs to update"
        },
        assign_type: {
          type: "string",
          enum: ["is_user", "person_id"],
          description: "'is_user' to mark as Omi wearer, 'person_id' to assign a known person"
        },
        value: {
          type: "string",
          description: "For is_user: 'true' or 'false'. For person_id: the person's UUID or 'null' to clear."
        }
      },
      required: ["conversation_id", "segment_ids", "assign_type", "value"]
    }
  },

  // ── App/Template Management ────────────────────────────────────

  {
    name: "get_enabled_apps",
    description: "List the user's currently enabled/installed apps and templates by ID.",
    inputSchema: {
      type: "object",
      properties: {}
    }
  },
  {
    name: "get_app_details",
    description: "Get full details for a specific app or template by ID. Returns name, description, capabilities, reviews, and configuration.",
    inputSchema: {
      type: "object",
      properties: {
        app_id: {
          type: "string",
          description: "The app/template ID"
        }
      },
      required: ["app_id"]
    }
  },
  {
    name: "enable_app",
    description: "Enable/install an app or template for the user.",
    inputSchema: {
      type: "object",
      properties: {
        app_id: {
          type: "string",
          description: "The app/template ID to enable"
        }
      },
      required: ["app_id"]
    }
  },
  {
    name: "disable_app",
    description: "Disable an app or template without deleting it. Can be re-enabled later.",
    inputSchema: {
      type: "object",
      properties: {
        app_id: {
          type: "string",
          description: "The app/template ID to disable"
        }
      },
      required: ["app_id"]
    }
  },
  {
    name: "delete_app",
    description: "Permanently delete an app or template. Only works for apps owned by the user.",
    inputSchema: {
      type: "object",
      properties: {
        app_id: {
          type: "string",
          description: "The app/template ID to delete"
        }
      },
      required: ["app_id"]
    }
  },

  // ── People/Speaker Profiles ────────────────────────────────────

  {
    name: "get_people",
    description: "List all known speaker profiles. These are contacts that Omi can recognize by voice in transcripts. Each person has an ID, name, and speech samples used for speaker diarization.",
    inputSchema: {
      type: "object",
      properties: {
        include_speech_samples: {
          type: "boolean",
          description: "Include speech sample URLs (default: true)"
        }
      }
    }
  },
  {
    name: "create_person",
    description: "Create a new speaker profile (or return existing one if name matches). After creation, use assign_segments to link transcript segments to this person - this triggers background speaker sample extraction for improved future voice recognition.",
    inputSchema: {
      type: "object",
      properties: {
        name: {
          type: "string",
          description: "Person's name (2-40 characters)"
        }
      },
      required: ["name"]
    }
  },
  {
    name: "update_person_name",
    description: "Rename a speaker profile.",
    inputSchema: {
      type: "object",
      properties: {
        person_id: {
          type: "string",
          description: "The person ID to rename"
        },
        name: {
          type: "string",
          description: "New name (2-40 characters)"
        }
      },
      required: ["person_id", "name"]
    }
  },
  {
    name: "delete_person",
    description: "Permanently delete a speaker profile and all associated speech samples.",
    inputSchema: {
      type: "object",
      properties: {
        person_id: {
          type: "string",
          description: "The person ID to delete"
        }
      },
      required: ["person_id"]
    }
  }
];

// ─── API Helpers ──────────────────────────────────────────────────

// Developer API helper (uses API key)
async function omiRequest(path, options = {}) {
  const url = new URL(path, BASE_URL);

  if (options.params) {
    for (const [key, value] of Object.entries(options.params)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const fetchOptions = {
    method: options.method || "GET",
    headers: {
      "Authorization": `Bearer ${API_KEY}`,
      "Content-Type": "application/json"
    }
  };

  if (options.body) {
    fetchOptions.body = JSON.stringify(options.body);
  }

  const response = await fetch(url.toString(), fetchOptions);

  if (!response.ok) {
    const errorText = await response.text().catch(() => "Unknown error");
    throw new Error(`Omi API error ${response.status}: ${errorText}`);
  }

  if (response.status === 204) {
    return { success: true };
  }

  return response.json();
}

// Internal API helper (uses Firebase Auth)
async function omiInternalRequest(path, options = {}) {
  const token = await getFirebaseIdToken();
  const url = new URL(path, BASE_URL);

  if (options.params) {
    for (const [key, value] of Object.entries(options.params)) {
      if (value !== undefined && value !== null) {
        url.searchParams.set(key, String(value));
      }
    }
  }

  const fetchOptions = {
    method: options.method || "GET",
    headers: {
      "Authorization": `Bearer ${token}`,
      "Content-Type": "application/json"
    }
  };

  if (options.body) {
    fetchOptions.body = JSON.stringify(options.body);
  }

  const response = await fetch(url.toString(), fetchOptions);

  if (!response.ok) {
    const errorText = await response.text().catch(() => "Unknown error");
    throw new Error(`Omi internal API error ${response.status}: ${errorText}`);
  }

  if (response.status === 204) {
    return { success: true };
  }

  return response.json();
}

// ─── Tool Handlers ─────────────────────────────────────────────────

// ══════════════════════════════════════════════════════════════════
// DEVELOPER API HANDLERS
// ══════════════════════════════════════════════════════════════════

// Memories

async function handleGetMemories(args = {}) {
  const params = {};
  if (args.limit) params.limit = args.limit;
  if (args.offset) params.offset = args.offset;
  if (args.categories) params.categories = args.categories;
  return JSON.stringify(await omiRequest("/v1/dev/user/memories", { params }), null, 2);
}

async function handleCreateMemory(args) {
  if (!args.content) throw new Error("content is required");
  const body = { content: args.content };
  if (args.category) body.category = args.category;
  if (args.visibility) body.visibility = args.visibility;
  if (args.tags) body.tags = args.tags;
  return JSON.stringify(await omiRequest("/v1/dev/user/memories", { method: "POST", body }), null, 2);
}

async function handleCreateMemoriesBatch(args) {
  if (!args.memories?.length) throw new Error("memories array is required");
  const body = { memories: args.memories };
  return JSON.stringify(await omiRequest("/v1/dev/user/memories/batch", { method: "POST", body }), null, 2);
}

async function handleUpdateMemory(args) {
  if (!args.memory_id) throw new Error("memory_id is required");
  const body = {};
  if (args.content !== undefined) body.content = args.content;
  if (args.visibility !== undefined) body.visibility = args.visibility;
  if (args.tags !== undefined) body.tags = args.tags;
  if (args.category !== undefined) body.category = args.category;
  if (Object.keys(body).length === 0) throw new Error("At least one field to update is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/memories/${args.memory_id}`, { method: "PATCH", body }), null, 2);
}

async function handleDeleteMemory(args) {
  if (!args.memory_id) throw new Error("memory_id is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/memories/${args.memory_id}`, { method: "DELETE" }), null, 2);
}

// Conversations (Developer API)

async function handleGetConversations(args = {}) {
  const params = {};
  if (args.limit) params.limit = args.limit;
  if (args.offset) params.offset = args.offset;
  if (args.include_transcript !== undefined) params.include_transcript = args.include_transcript;
  if (args.start_date) params.start_date = args.start_date;
  if (args.end_date) params.end_date = args.end_date;
  if (args.categories) params.categories = args.categories;
  return JSON.stringify(await omiRequest("/v1/dev/user/conversations", { params }), null, 2);
}

async function handleGetConversation(args) {
  if (!args.conversation_id) throw new Error("conversation_id is required");
  const params = {};
  if (args.include_transcript !== undefined) params.include_transcript = args.include_transcript;
  return JSON.stringify(await omiRequest(`/v1/dev/user/conversations/${args.conversation_id}`, { params }), null, 2);
}

async function handleCreateConversation(args) {
  if (!args.text) throw new Error("text is required");
  const body = { text: args.text };
  if (args.text_source) body.text_source = args.text_source;
  if (args.text_source_spec) body.text_source_spec = args.text_source_spec;
  if (args.started_at) body.started_at = args.started_at;
  if (args.finished_at) body.finished_at = args.finished_at;
  if (args.language) body.language = args.language;
  return JSON.stringify(await omiRequest("/v1/dev/user/conversations", { method: "POST", body }), null, 2);
}

async function handleCreateConversationFromSegments(args) {
  if (!args.transcript_segments?.length) throw new Error("transcript_segments array is required");
  const body = { transcript_segments: args.transcript_segments };
  if (args.source) body.source = args.source;
  if (args.started_at) body.started_at = args.started_at;
  if (args.finished_at) body.finished_at = args.finished_at;
  if (args.language) body.language = args.language;
  return JSON.stringify(await omiRequest("/v1/dev/user/conversations/from-segments", { method: "POST", body }), null, 2);
}

async function handleUpdateConversation(args) {
  if (!args.conversation_id) throw new Error("conversation_id is required");
  const body = {};
  if (args.title !== undefined) body.title = args.title;
  if (args.discarded !== undefined) body.discarded = args.discarded;
  if (Object.keys(body).length === 0) throw new Error("At least one field (title or discarded) is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/conversations/${args.conversation_id}`, { method: "PATCH", body }), null, 2);
}

async function handleDeleteConversation(args) {
  if (!args.conversation_id) throw new Error("conversation_id is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/conversations/${args.conversation_id}`, { method: "DELETE" }), null, 2);
}

// Action Items

async function handleGetActionItems(args = {}) {
  const params = {};
  if (args.limit) params.limit = args.limit;
  if (args.offset) params.offset = args.offset;
  if (args.completed !== undefined) params.completed = args.completed;
  if (args.conversation_id) params.conversation_id = args.conversation_id;
  if (args.start_date) params.start_date = args.start_date;
  if (args.end_date) params.end_date = args.end_date;
  return JSON.stringify(await omiRequest("/v1/dev/user/action-items", { params }), null, 2);
}

async function handleCreateActionItem(args) {
  if (!args.description) throw new Error("description is required");
  const body = { description: args.description };
  if (args.completed !== undefined) body.completed = args.completed;
  if (args.due_at) body.due_at = args.due_at;
  return JSON.stringify(await omiRequest("/v1/dev/user/action-items", { method: "POST", body }), null, 2);
}

async function handleCreateActionItemsBatch(args) {
  if (!args.action_items?.length) throw new Error("action_items array is required");
  const body = { action_items: args.action_items };
  return JSON.stringify(await omiRequest("/v1/dev/user/action-items/batch", { method: "POST", body }), null, 2);
}

async function handleUpdateActionItem(args) {
  if (!args.action_item_id) throw new Error("action_item_id is required");
  const body = {};
  if (args.description !== undefined) body.description = args.description;
  if (args.completed !== undefined) body.completed = args.completed;
  if (args.due_at !== undefined) body.due_at = args.due_at;
  if (Object.keys(body).length === 0) throw new Error("At least one field to update is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/action-items/${args.action_item_id}`, { method: "PATCH", body }), null, 2);
}

async function handleDeleteActionItem(args) {
  if (!args.action_item_id) throw new Error("action_item_id is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/action-items/${args.action_item_id}`, { method: "DELETE" }), null, 2);
}

// Goals

async function handleGetGoals(args = {}) {
  const params = {};
  if (args.limit) params.limit = args.limit;
  if (args.include_inactive !== undefined) params.include_inactive = args.include_inactive;
  return JSON.stringify(await omiRequest("/v1/dev/user/goals", { params }), null, 2);
}

async function handleCreateGoal(args) {
  if (!args.title) throw new Error("title is required");
  if (args.target_value === undefined) throw new Error("target_value is required");
  const body = { title: args.title, target_value: args.target_value };
  if (args.goal_type) body.goal_type = args.goal_type;
  if (args.current_value !== undefined) body.current_value = args.current_value;
  if (args.min_value !== undefined) body.min_value = args.min_value;
  if (args.max_value !== undefined) body.max_value = args.max_value;
  if (args.unit) body.unit = args.unit;
  return JSON.stringify(await omiRequest("/v1/dev/user/goals", { method: "POST", body }), null, 2);
}

async function handleUpdateGoal(args) {
  if (!args.goal_id) throw new Error("goal_id is required");
  const body = {};
  if (args.title !== undefined) body.title = args.title;
  if (args.target_value !== undefined) body.target_value = args.target_value;
  if (args.current_value !== undefined) body.current_value = args.current_value;
  if (args.min_value !== undefined) body.min_value = args.min_value;
  if (args.max_value !== undefined) body.max_value = args.max_value;
  if (args.unit !== undefined) body.unit = args.unit;
  if (Object.keys(body).length === 0) throw new Error("At least one field to update is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/goals/${args.goal_id}`, { method: "PATCH", body }), null, 2);
}

async function handleUpdateGoalProgress(args) {
  if (!args.goal_id) throw new Error("goal_id is required");
  if (args.current_value === undefined) throw new Error("current_value is required");
  const params = { current_value: args.current_value };
  return JSON.stringify(await omiRequest(`/v1/dev/user/goals/${args.goal_id}/progress`, { method: "PATCH", params }), null, 2);
}

async function handleGetGoalHistory(args) {
  if (!args.goal_id) throw new Error("goal_id is required");
  const params = {};
  if (args.days) params.days = args.days;
  return JSON.stringify(await omiRequest(`/v1/dev/user/goals/${args.goal_id}/history`, { params }), null, 2);
}

async function handleDeleteGoal(args) {
  if (!args.goal_id) throw new Error("goal_id is required");
  return JSON.stringify(await omiRequest(`/v1/dev/user/goals/${args.goal_id}`, { method: "DELETE" }), null, 2);
}

// ══════════════════════════════════════════════════════════════════
// INTERNAL API HANDLERS
// ══════════════════════════════════════════════════════════════════

// Conversation Lifecycle

async function handleGetConversationsByStatus(args = {}) {
  const params = {};
  params.statuses = args.statuses || "in_progress,processing,completed,failed";
  if (args.limit) params.limit = args.limit;
  if (args.offset) params.offset = args.offset;
  if (args.include_discarded !== undefined) params.include_discarded = args.include_discarded;
  if (args.start_date) params.start_date = args.start_date;
  if (args.end_date) params.end_date = args.end_date;
  return JSON.stringify(await omiInternalRequest("/v1/conversations", { params }), null, 2);
}

async function handleProcessInProgressConversation(args = {}) {
  return JSON.stringify(await omiInternalRequest("/v1/conversations", { method: "POST", body: {} }), null, 2);
}

async function handleReprocessConversation(args) {
  if (!args.conversation_id) throw new Error("conversation_id is required");
  const params = {};
  if (args.language_code) params.language_code = args.language_code;
  if (args.app_id) params.app_id = args.app_id;
  return JSON.stringify(
    await omiInternalRequest(`/v1/conversations/${args.conversation_id}/reprocess`, { method: "POST", params }),
    null, 2
  );
}

// Conversation Search & Merge

async function handleSearchConversations(args) {
  if (!args.query) throw new Error("query is required");
  const body = { query: args.query };
  if (args.page !== undefined) body.page = args.page;
  if (args.per_page !== undefined) body.per_page = args.per_page;
  if (args.include_discarded !== undefined) body.include_discarded = args.include_discarded;
  if (args.start_date) body.start_date = args.start_date;
  if (args.end_date) body.end_date = args.end_date;
  return JSON.stringify(await omiInternalRequest("/v1/conversations/search", { method: "POST", body }), null, 2);
}

async function handleMergeConversations(args) {
  if (!args.conversation_ids?.length || args.conversation_ids.length < 2) {
    throw new Error("At least 2 conversation_ids are required");
  }
  const body = { conversation_ids: args.conversation_ids };
  if (args.reprocess !== undefined) body.reprocess = args.reprocess;
  return JSON.stringify(await omiInternalRequest("/v1/conversations/merge", { method: "POST", body }), null, 2);
}

// Transcript Segment Editing

async function handleEditSegmentText(args) {
  if (!args.conversation_id) throw new Error("conversation_id is required");
  if (!args.segment_id) throw new Error("segment_id is required");
  if (!args.text) throw new Error("text is required");
  const body = { segment_id: args.segment_id, text: args.text };
  return JSON.stringify(
    await omiInternalRequest(`/v1/conversations/${args.conversation_id}/segments/text`, { method: "PATCH", body }),
    null, 2
  );
}

async function handleAssignSegments(args) {
  if (!args.conversation_id) throw new Error("conversation_id is required");
  if (!args.segment_ids?.length) throw new Error("segment_ids array is required");
  if (!args.assign_type) throw new Error("assign_type is required (is_user or person_id)");
  if (args.value === undefined) throw new Error("value is required");
  const body = {
    segment_ids: args.segment_ids,
    assign_type: args.assign_type,
    value: args.value
  };
  return JSON.stringify(
    await omiInternalRequest(`/v1/conversations/${args.conversation_id}/segments/assign`, { method: "POST", body }),
    null, 2
  );
}

// App/Template Management

async function handleGetEnabledApps(args = {}) {
  return JSON.stringify(await omiInternalRequest("/v1/apps/enabled"), null, 2);
}

async function handleGetAppDetails(args) {
  if (!args.app_id) throw new Error("app_id is required");
  return JSON.stringify(await omiInternalRequest(`/v1/apps/${args.app_id}`), null, 2);
}

async function handleEnableApp(args) {
  if (!args.app_id) throw new Error("app_id is required");
  const params = { app_id: args.app_id };
  return JSON.stringify(await omiInternalRequest("/v1/apps/enable", { method: "POST", params }), null, 2);
}

async function handleDisableApp(args) {
  if (!args.app_id) throw new Error("app_id is required");
  const params = { app_id: args.app_id };
  return JSON.stringify(await omiInternalRequest("/v1/apps/disable", { method: "POST", params }), null, 2);
}

async function handleDeleteApp(args) {
  if (!args.app_id) throw new Error("app_id is required");
  return JSON.stringify(await omiInternalRequest(`/v1/apps/${args.app_id}`, { method: "DELETE" }), null, 2);
}

// People/Speaker Profiles

async function handleGetPeople(args = {}) {
  const params = {};
  if (args.include_speech_samples !== undefined) params.include_speech_samples = args.include_speech_samples;
  return JSON.stringify(await omiInternalRequest("/v1/users/people", { params }), null, 2);
}

async function handleCreatePerson(args) {
  if (!args.name) throw new Error("name is required");
  const body = { name: args.name };
  return JSON.stringify(await omiInternalRequest("/v1/users/people", { method: "POST", body }), null, 2);
}

async function handleUpdatePersonName(args) {
  if (!args.person_id) throw new Error("person_id is required");
  if (!args.name) throw new Error("name is required");
  const params = { value: args.name };
  return JSON.stringify(
    await omiInternalRequest(`/v1/users/people/${args.person_id}/name`, { method: "PATCH", params }),
    null, 2
  );
}

async function handleDeletePerson(args) {
  if (!args.person_id) throw new Error("person_id is required");
  return JSON.stringify(await omiInternalRequest(`/v1/users/people/${args.person_id}`, { method: "DELETE" }), null, 2);
}

// ─── Tool Router ───────────────────────────────────────────────────
async function executeTool(name, args) {
  switch (name) {
    // Developer API - Memories
    case "get_memories":            return await handleGetMemories(args);
    case "create_memory":           return await handleCreateMemory(args);
    case "create_memories_batch":   return await handleCreateMemoriesBatch(args);
    case "update_memory":           return await handleUpdateMemory(args);
    case "delete_memory":           return await handleDeleteMemory(args);
    // Developer API - Conversations
    case "get_conversations":                   return await handleGetConversations(args);
    case "get_conversation":                    return await handleGetConversation(args);
    case "create_conversation":                 return await handleCreateConversation(args);
    case "create_conversation_from_segments":   return await handleCreateConversationFromSegments(args);
    case "update_conversation":                 return await handleUpdateConversation(args);
    case "delete_conversation":                 return await handleDeleteConversation(args);
    // Developer API - Action Items
    case "get_action_items":            return await handleGetActionItems(args);
    case "create_action_item":          return await handleCreateActionItem(args);
    case "create_action_items_batch":   return await handleCreateActionItemsBatch(args);
    case "update_action_item":          return await handleUpdateActionItem(args);
    case "delete_action_item":          return await handleDeleteActionItem(args);
    // Developer API - Goals
    case "get_goals":               return await handleGetGoals(args);
    case "create_goal":             return await handleCreateGoal(args);
    case "update_goal":             return await handleUpdateGoal(args);
    case "update_goal_progress":    return await handleUpdateGoalProgress(args);
    case "get_goal_history":        return await handleGetGoalHistory(args);
    case "delete_goal":             return await handleDeleteGoal(args);
    // Internal API - Conversation Lifecycle
    case "get_conversations_by_status":           return await handleGetConversationsByStatus(args);
    case "process_in_progress_conversation":      return await handleProcessInProgressConversation(args);
    case "reprocess_conversation":                return await handleReprocessConversation(args);
    // Internal API - Conversation Search & Merge
    case "search_conversations":    return await handleSearchConversations(args);
    case "merge_conversations":     return await handleMergeConversations(args);
    // Internal API - Transcript Segment Editing
    case "edit_segment_text":       return await handleEditSegmentText(args);
    case "assign_segments":         return await handleAssignSegments(args);
    // Internal API - App/Template Management
    case "get_enabled_apps":        return await handleGetEnabledApps(args);
    case "get_app_details":         return await handleGetAppDetails(args);
    case "enable_app":              return await handleEnableApp(args);
    case "disable_app":             return await handleDisableApp(args);
    case "delete_app":              return await handleDeleteApp(args);
    // Internal API - People/Speaker Profiles
    case "get_people":              return await handleGetPeople(args);
    case "create_person":           return await handleCreatePerson(args);
    case "update_person_name":      return await handleUpdatePersonName(args);
    case "delete_person":           return await handleDeletePerson(args);

    default: throw new Error(`Unknown tool: ${name}`);
  }
}

// ─── MCP Message Handler ───────────────────────────────────────────
async function handleMessage(message) {
  const { id, method, params } = message;

  switch (method) {
    case "initialize":
      return {
        jsonrpc: JSONRPC_VERSION,
        id,
        result: {
          protocolVersion: MCP_PROTOCOL_VERSION,
          capabilities: SERVER_CAPABILITIES,
          serverInfo: SERVER_INFO
        }
      };

    case "notifications/initialized":
    case "notifications/cancelled":
      return null;

    case "tools/list":
      return {
        jsonrpc: JSONRPC_VERSION,
        id,
        result: { tools: TOOLS }
      };

    case "tools/call": {
      const toolName = params?.name;
      const toolArgs = params?.arguments || {};

      try {
        const result = await executeTool(toolName, toolArgs);
        return {
          jsonrpc: JSONRPC_VERSION,
          id,
          result: {
            content: [{ type: "text", text: result }]
          }
        };
      } catch (error) {
        return {
          jsonrpc: JSONRPC_VERSION,
          id,
          result: {
            content: [{ type: "text", text: `Error: ${error.message}` }],
            isError: true
          }
        };
      }
    }

    case "ping":
      return {
        jsonrpc: JSONRPC_VERSION,
        id,
        result: {}
      };

    default:
      if (id !== undefined) {
        return {
          jsonrpc: JSONRPC_VERSION,
          id,
          error: {
            code: -32601,
            message: `Method not found: ${method}`
          }
        };
      }
      return null;
  }
}

// ─── stdio Transport (newline-delimited JSON) ──────────────────────
let inputBuffer = "";

process.stdin.setEncoding("utf8");
process.stdin.on("data", async (chunk) => {
  inputBuffer += chunk;

  let newlineIdx;
  while ((newlineIdx = inputBuffer.indexOf("\n")) !== -1) {
    const line = inputBuffer.substring(0, newlineIdx).trim();
    inputBuffer = inputBuffer.substring(newlineIdx + 1);

    if (!line) continue;

    try {
      const message = JSON.parse(line);
      const response = await handleMessage(message);
      if (response) {
        sendMessage(response);
      }
    } catch (error) {
      process.stderr.write(`Error processing message: ${error.message}\n`);
    }
  }
});

function sendMessage(message) {
  process.stdout.write(JSON.stringify(message) + "\n");
}

process.stdin.on("end", () => process.exit(0));
process.on("SIGINT", () => process.exit(0));
process.on("SIGTERM", () => process.exit(0));
process.on("unhandledRejection", (error) => {
  process.stderr.write(`Unhandled rejection: ${error.message}\n`);
});
